import {BI} from "@ckb-lumos/bi";
import {Cell, since} from "@ckb-lumos/base";
import {common, dao} from "@ckb-lumos/common-scripts";
import {key} from "@ckb-lumos/hd";
import {sealTransaction, TransactionSkeleton, TransactionSkeletonType} from "@ckb-lumos/helpers";
import {config} from "@ckb-lumos/lumos";
import {RPC as DevRPC} from "ckb-js-toolkit";
import {
    ACCOUNT_PRIVATE, ACCOUNT_PRIVATE2, CKB_DEV_RPC_URL, CKB_LIGHT_RPC_URL,
    lightClientRPC, rpcDevCLient, rpcDevIndexClient
} from "../../config/config";
import {cleanAllEnv, startDevFullNode, startDevLightClient} from "../../service/CkbDevService";
import {startSerialClock} from "./serial-clock";
import {waitForDev} from "../../service/devWait";
import {generateAccountFromPrivateKey} from "../../service/transfer";

const assert = require("node:assert/strict");

describe("DaoScriptSizeVerifier", function () {
    this.timeout(35 * 60_000);

    it("DaoLockSizeMismatch", async () => {
        // 1. 启动独立的一秒矿工和轻端；40 为固定检查点，两条脚本应追上且全节点应继续出块。
        // 2. 经轻客户端存入 200 CKB，用全节点确认存款 cell。
        // 3. 从同一存款构造两笔无效取款，分别验证锁长度和不存在的 header dep。
        // 4. 提交合法取款，用全节点确认它花费了这笔存款。
        // 5. 签名解锁交易，在 DAO 锁定期内应因 since 未成熟而被拒绝。
        // 6. 分段推进 180 个 epoch，同一笔解锁交易应被接受并上链。

        // 1. 启动独立的一秒矿工和轻端；40 为固定检查点，两条脚本应追上且全节点应继续出块。
        await cleanAllEnv();
        await startDevFullNode();
        const fullNode = await rpcDevCLient.localNodeInfo();
        const dev = DevRPC.create(CKB_DEV_RPC_URL);
        const genesis = await rpcDevCLient.getBlockByNumber("0x0");
        initConfig(genesis.transactions[1].hash, genesis.transactions[0].hash);
        const miner = generateAccountFromPrivateKey(ACCOUNT_PRIVATE);
        const watched = [miner.lockScript, generateAccountFromPrivateKey(ACCOUNT_PRIVATE2).lockScript];
        const checkpoint = BI.from(genesis.header.number).add(40);
        let clockHeight = BI.from(genesis.header.number).toNumber();
        const clock = startSerialClock(1000, async () => {
            const parent = await rpcDevCLient.getTipHeader();
            const next = BI.from(parent.number).add(1).toHexString();
            const template = await dev.get_block_template();
            if (template.parent_hash !== parent.hash || template.number !== next) return;
            const mined = await dev.generate_block();
            const head = await rpcDevCLient.getTipHeader();
            assert.equal(head.hash, mined, "[1] 全节点：本次定时生成的块应成为规范链尖");
            assert.equal(head.parentHash, parent.hash, "[1] 全节点：定时出块应延伸上一个链尖");
            assert.equal(head.number, next, "[1] 全节点：每次有效 tick 只推进一个高度");
            clockHeight = BI.from(head.number).toNumber();
            console.log("[clock]", JSON.stringify({height: clockHeight, hash: head.hash, at: new Date().toISOString()}));
        });
        try {
            const firstNumber = BI.from(genesis.header.number).add(1).toHexString();
            const firstHash = await waitForDev("[1] first scheduled block", () => {
                clock.check(); return rpcDevCLient.getBlockHash(firstNumber);
            }, hash => !!hash, 100);
            const first = await rpcDevCLient.getHeader(firstHash);
            assert.equal(first.parentHash, genesis.header.hash, "[1] 全节点：定时生成的首块应接在创世块后");
            await startDevLightClient(fullNode.nodeId);
            const lightDev = DevRPC.create(CKB_LIGHT_RPC_URL);
            const peers = await waitForDev("[1] light connects to dev node", async (): Promise<string[]> => {
                clock.check(); return (await lightDev.get_peers()).map(p => p.node_id);
            }, ids => ids.indexOf(fullNode.nodeId) !== -1);
            assert.deepEqual(peers, [fullNode.nodeId], "[1] 轻客户端：唯一 peer 应为本轮全节点");
            const lightGenesis = await lightClientRPC.getGenesisBlock();
            assert.equal(lightGenesis.header.hash, genesis.header.hash, "[1] 轻客户端：应连接到本轮 dev 链");
            await lightClientRPC.setScripts(watched.map(script => ({script, scriptType: "lock", blockNumber: "0x0"})));
            const ready = await waitForDev("[1] both DAO scripts and the proved canonical chain reach fixed height 40", async () => {
                clock.check();
                const light = await lightClientRPC.getTipHeader();
                return {produced: clockHeight, light, canonical: await rpcDevCLient.getBlockHash(light.number),
                    index: await rpcDevCLient.getIndexerTip(), scripts: await lightClientRPC.getScripts()};
            }, s => s.produced > checkpoint.toNumber() && checkpoint.lte(s.light.number) && s.light.hash === s.canonical &&
                !!s.index && checkpoint.lte(s.index.blockNumber) && s.scripts.length === watched.length &&
                watched.every(w => s.scripts.some(r => r.scriptType === "lock" && r.script.codeHash === w.codeHash &&
                    r.script.hashType === w.hashType && r.script.args === w.args && checkpoint.lte(r.blockNumber))), 250);
            console.log("[1] DAO fixed checkpoint", JSON.stringify({target: checkpoint.toNumber(), full: ready.produced,
                proved: ready.light.number, scripts: ready.scripts.map(s => s.blockNumber)}));
        } finally {
            await clock.stop();
        }
        // 同一全节点的定时矿工已停止并排空；后续由分段出块接管，两个生产者不并发。
        let tip = await rpcDevCLient.getTipHeader();

        // 只控制本案的出块节奏，不改全局矿工。每批最多 80 块，等证明和脚本都追上才发下一批。
        const advance = async (step: number, done: (header: typeof tip) => boolean) => {
            const deadline = Date.now() + 20 * 60_000;
            let batchSize = 0;
            while (!done(tip)) {
                assert.ok(Date.now() < deadline, `[${step}] 全节点：准备链超时，最后高度 ${tip.number}`);
                const parent = tip;
                const next = BI.from(parent.number).add(1).toHexString();
                const label = `[${step}] DaoLockSizeMismatch #${BI.from(next).toNumber()}`;
                await waitForDev(`${label} template on ${parent.hash}`, async () => {
                    const template = await dev.get_block_template();
                    return {parent: template.parent_hash, number: template.number};
                }, t => t.parent === parent.hash && t.number === next, 100);
                const hash = await dev.generate_block();
                tip = await rpcDevCLient.getTipHeader();
                assert.equal(tip.hash, hash, `${label} 全节点：新块应为链尖`);
                assert.equal(tip.parentHash, parent.hash, `${label} 全节点：新块应延伸上一块`);
                assert.equal(tip.number, next, `${label} 全节点：应只推进一块`);
                if (++batchSize === 80 || done(tip)) {
                    batchSize = 0;
                    await waitForDev(`${label} light proof for ${hash}`, async () => {
                        const light = await lightClientRPC.getTipHeader();
                        return {number: light.number, hash: light.hash};
                    }, h => h.hash === hash);
                    const index = await waitForDev(`${label} full indexer for ${hash}`,
                        () => rpcDevCLient.getIndexerTip(), h => !!h && h.blockHash === hash);
                    const scripts = await waitForDev(`${label} watched locks at ${next}`, () => lightClientRPC.getScripts(),
                        rows => rows.length === watched.length && watched.every(lock => rows.some(r =>
                            r.scriptType === "lock" && r.script.codeHash === lock.codeHash && r.script.hashType === lock.hashType &&
                            r.script.args === lock.args && BI.from(r.blockNumber).gte(next))));
                    console.log(`${label} proven=${hash} index=${index.blockNumber} scripts=${scripts.map(s => s.blockNumber)}`);
                }
            }
        };
        const advanceBlocks = async (step: number, blocks: number) => {
            const height = BI.from(tip.number).add(blocks);
            await advance(step, h => height.lte(h.number));
        };

        // 2. 经轻客户端存入 200 CKB，用全节点确认存款 cell。
        const emptyTx = () => TransactionSkeleton({cellProvider: rpcDevIndexClient});
        const deposit = await dao.deposit(emptyTx(), miner.address, miner.address, BI.from(200).mul(100000000));
        const depositTx = sign(await common.payFeeByFeeRate(deposit, [miner.address], 1000));
        const received = (tx: {txStatus: {status: string}}) =>
            !!tx && ["pending", "proposed", "committed"].indexOf(tx.txStatus.status) !== -1;
        const depositHash = await lightClientRPC.sendTransaction(depositTx);
        await waitForDev(`[2] 全节点收到存款 ${depositHash}`, () => rpcDevCLient.getTransaction(depositHash), received);
        await advanceBlocks(2, 80);
        const dep = await rpcDevCLient.getTransaction(depositHash);
        assert.equal(dep.txStatus.status, "committed", "[2] 全节点：DAO 存款应已确认");
        const depHeader = await rpcDevCLient.getHeader(dep.txStatus.blockHash!);
        const depositCell: Cell = {cellOutput: dep.transaction.outputs[0], data: dep.transaction.outputsData[0],
            outPoint: {txHash: depositHash, index: "0x0"}, blockHash: depHeader.hash, blockNumber: depHeader.number};

        // 3. 从同一存款构造两笔无效取款，分别验证锁长度和不存在的 header dep。
        const withdraw = await dao.withdraw(emptyTx(), depositCell, miner.address);
        const valid = await common.payFeeByFeeRate(withdraw, [miner.address], 1000);
        const shortLock = valid.update("outputs", outputs => outputs.update(0, cell => ({
            ...cell, cellOutput: {...cell.cellOutput, lock: {...cell.cellOutput.lock, args: "0x12"}}
        })));
        await assert.rejects(() => lightClientRPC.sendTransaction(sign(shortLock)), (error: Error) => {
            console.log(`[3] DaoLockSizeMismatch: ${error.message}`);
            return error.message.indexOf("The lock script size of deposit cell at index 0 does not match the withdrawing cell at the same index") !== -1;
        }, "[3] 轻客户端：缩短取款锁应得到 DaoLockSizeMismatch");

        const missing = "0x" + "ff".repeat(32);
        const missingHeader = await rpcDevCLient.getHeader(missing);
        assert.equal(missingHeader, null, "[3] 全节点：替代的 header dep 应不存在");
        const missingDep = valid.update("headerDeps", deps => deps.set(0, missing));
        await assert.rejects(() => lightClientRPC.sendTransaction(sign(missingDep)), (error: Error) => {
            console.log(`[3] missing DAO header: ${error.message}`);
            // Resolve may reject the header directly, or the DAO script may report CKB_ITEM_MISSING.
            const daoCodeHash = depositCell.cellOutput.type!.codeHash.slice(2);
            return (error.message.includes("InvalidHeader") && error.message.includes(missing.slice(2))) ||
                (error.message.includes("error code 2 ") && error.message.includes(`by-type-hash/${daoCodeHash}.html#2`));
        }, "[3] 轻客户端：不存在的 header dep 应被拒绝");

        // 4. 提交合法取款，用全节点确认它花费了这笔存款。
        const withdrawHash = await lightClientRPC.sendTransaction(sign(valid));
        await waitForDev(`[4] 全节点收到取款 ${withdrawHash}`, () => rpcDevCLient.getTransaction(withdrawHash), received);
        await advanceBlocks(4, 80);
        const wd = await rpcDevCLient.getTransaction(withdrawHash);
        assert.equal(wd.txStatus.status, "committed", "[4] 全节点：合法取款应已确认");
        assert.deepEqual(wd.transaction.inputs[0].previousOutput, depositCell.outPoint, "[4] 全节点：取款应花费已确认的存款");
        const wdHeader = await rpcDevCLient.getHeader(wd.txStatus.blockHash!);
        const withdrawCell: Cell = {cellOutput: wd.transaction.outputs[0], data: wd.transaction.outputsData[0],
            outPoint: {txHash: withdrawHash, index: "0x0"}, blockHash: wdHeader.hash, blockNumber: wdHeader.number};

        // 5. 签名解锁交易，在 DAO 锁定期内应因 since 未成熟而被拒绝。
        const unlock = await dao.unlock(emptyTx(), depositCell, withdrawCell, miner.address, ACCOUNT_PRIVATE);
        const unlockTx = sign(await common.payFeeByFeeRate(unlock, [miner.address], 1000));
        const unlockSince = unlockTx.inputs[0].since;
        assert.equal(since.validateAbsoluteEpochSince(unlockSince, tip.epoch), false, "[5] 全节点：解锁输入的 since 尚未成熟");
        await assert.rejects(() => lightClientRPC.sendTransaction(unlockTx), (error: Error) => {
            console.log(`[5] immature DAO unlock: ${error.message}`);
            return /Immature\(Inputs\[0\]\).*since requirement/.test(error.message);
        }, "[5] 轻客户端：锁定期内应明确拒绝未成熟的解锁输入");

        // 6. 分段推进 180 个 epoch，同一笔解锁交易应被接受并上链。
        const epoch = since.parseEpoch(tip.epoch);
        const target = since.generateAbsoluteEpochSince({...epoch, number: epoch.number + 180});
        await advance(6, h => since.validateAbsoluteEpochSince(target, h.epoch));
        assert.equal(since.validateAbsoluteEpochSince(unlockSince, tip.epoch), true, "[6] 全节点：解锁输入的 since 应已成熟");
        const unlockHash = await lightClientRPC.sendTransaction(unlockTx);
        await waitForDev(`[6] 全节点收到解锁 ${unlockHash}`, () => rpcDevCLient.getTransaction(unlockHash), received);
        await advanceBlocks(6, 10);
        const receipt = await rpcDevCLient.getTransaction(unlockHash);
        assert.equal(receipt.txStatus.status, "committed", "[6] 全节点：同一笔解锁交易成熟后应已确认");
        assert.deepEqual(receipt.transaction.inputs[0].previousOutput, withdrawCell.outPoint, "[6] 全节点：解锁应花费本轮取款 cell");
        console.log(`DaoLockSizeMismatch committed: deposit=${depositHash} withdraw=${withdrawHash} unlock=${unlockHash}`);
    });
});

function sign(skeleton: TransactionSkeletonType) {
    const prepared = common.prepareSigningEntries(skeleton);
    const signature = key.signRecoverable(prepared.get("signingEntries").get(0).message, ACCOUNT_PRIVATE);
    return sealTransaction(prepared, [signature]);
}

function initConfig(SECP256K1_BLAKE160_HASH: string, DAO_HASH: string) {
    config.initializeConfig(
        config.createConfig({
            PREFIX: "ckt",
            SCRIPTS: {
                SECP256K1_BLAKE160: {
                    CODE_HASH:
                        "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
                    HASH_TYPE: "type",
                    TX_HASH: SECP256K1_BLAKE160_HASH,
                    INDEX: "0x0",
                    DEP_TYPE: "depGroup",
                    SHORT_ID: 0,
                },
                SECP256K1_BLAKE160_MULTISIG: {
                    CODE_HASH:
                        "0x5c5069eb0857efc65e1bca0c07df34c31663b3622fd3876c876320fc9634e2a8",
                    HASH_TYPE: "type",
                    TX_HASH: SECP256K1_BLAKE160_HASH,
                    INDEX: "0x1",
                    DEP_TYPE: "depGroup",
                    SHORT_ID: 1,
                },
                DAO: {
                    CODE_HASH:
                        "0x82d76d1b75fe2fd9a27dfbaa65a039221a380d76c926f378d3f81cf3e7e13f2e",
                    HASH_TYPE: "type",
                    TX_HASH:
                    DAO_HASH,
                    INDEX: "0x2",
                    DEP_TYPE: "code",
                },
                SUDT: {
                    CODE_HASH:
                        "0xc5e5dcf215925f7ef4dfaf5f4b4f105bc321c02776d6e7d52a1db3fcd9d011a4",
                    HASH_TYPE: "type",
                    TX_HASH:
                        "0xe12877ebd2c3c364dc46c5c992bcfaf4fee33fa13eebdf82c591fc9825aab769",
                    INDEX: "0x0",
                    DEP_TYPE: "code",
                },
                ANYONE_CAN_PAY: {
                    CODE_HASH:
                        "0x3419a1c09eb2567f6552ee7a8ecffd64155cffe0f1796e6e61ec088d740c1356",
                    HASH_TYPE: "type",
                    TX_HASH:
                        "0xec26b0f85ed839ece5f11c4c4e837ec359f5adc4420410f6453b1f6b60fb96a6",
                    INDEX: "0x0",
                    DEP_TYPE: "depGroup",
                    SHORT_ID: 2,
                },
                OMNILOCK: {
                    CODE_HASH:
                        "0xf329effd1c475a2978453c8600e1eaf0bc2087ee093c3ee64cc96ec6847752cb",
                    HASH_TYPE: "type",
                    TX_HASH:
                        "0x27b62d8be8ed80b9f56ee0fe41355becdb6f6a40aeba82d3900434f43b1c8b60",
                    INDEX: "0x0",
                    DEP_TYPE: "code",
                },
            },
        })
    )
}
