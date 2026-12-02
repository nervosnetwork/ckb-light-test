const assert = require("node:assert/strict");
import {BI} from "@ckb-lumos/bi";
import {createECDH} from "crypto";
import {blockchain, utils} from "@ckb-lumos/base";
import {commons, config, hd, helpers} from "@ckb-lumos/lumos";
import {RPC as DevRPC} from "ckb-js-toolkit";
import {generateAccountFromPrivateKey} from "../../service/transfer";
import {ACCOUNT_PRIVATE, CKB_DEV_RPC_URL, CKB_LIGHT_RPC_URL, lightClientRPC, rpcDevCLient} from "../../config/config";
import {cleanAllEnv, startDevFullNode, startDevLightClient} from "../../service/CkbDevService";
import {waitForDev} from "../../service/devWait";
import {startSerialClock} from "./serial-clock";

describe("minFeeVerifier", function () {
    this.timeout(30 * 60_000);

    it("fee too low", async () => {
        // 1. 启动全节点独立的一秒矿工，首块后连接轻端并登记两把锁；两端应在同一条 dev 链上。
        // 2. 定时矿工过 40 不停；在前 40 块内固定一笔矿工奖励，核实两端都认识同一个可花费输入。
        // 3. 花同一奖励、支付同样的 100 CKB；1 shannon 应被明确拒绝，4640 shannons 应被接受并上链。

        // 1. 启动全节点独立的一秒矿工，首块后连接轻端并登记两把锁；两端应在同一条 dev 链上。
        await cleanAllEnv();
        await startDevFullNode();
        const full = DevRPC.create(CKB_DEV_RPC_URL);
        const fullInfo = await rpcDevCLient.localNodeInfo();
        const genesis = await rpcDevCLient.getBlockByNumber("0x0");
        let clockHeight = BI.from(genesis.header.number).toNumber();
        const clock = startSerialClock(1000, async () => {
            const parent = await rpcDevCLient.getTipHeader();
            const next = BI.from(parent.number).add(1).toHexString();
            const template = await full.get_block_template();
            if (template.parent_hash !== parent.hash || template.number !== next) return;
            const mined = await full.generate_block();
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
            await startDevLightClient(fullInfo.nodeId);
            const light = DevRPC.create(CKB_LIGHT_RPC_URL);
            const lightGenesis = await lightClientRPC.getGenesisBlock();
            const peers = await waitForDev("[1] light connects to its only full node",
                async (): Promise<string[]> => { clock.check(); return (await light.get_peers()).map(p => p.node_id); },
                ids => ids.indexOf(fullInfo.nodeId) !== -1);
            assert.equal(lightGenesis.header.hash, genesis.header.hash, "[1] 轻端：应使用同一创世块");
            assert.deepEqual(peers, [fullInfo.nodeId], "[1] 轻端：应只连接本轮全节点");
            const miner = generateAccountFromPrivateKey(ACCOUNT_PRIVATE);
            // 独立重跑时使用新收款锁；矿工锁由 dev 创世配置决定。
            const receiverKey = createECDH("secp256k1");
            const receiverLock = {...miner.lockScript, args: hd.key.publicKeyToBlake160("0x" + receiverKey.generateKeys("hex", "compressed"))};
            const watched = [miner.lockScript, receiverLock];
            await lightClientRPC.setScripts(watched.map(script => ({script, scriptType: "lock", blockNumber: "0x0"})));

            // 2. 定时矿工过 40 不停；在前 40 块内固定一笔矿工奖励，核实两端都认识同一个可花费输入。
            const target = BI.from(genesis.header.number).add(40);
            const sync = await waitForDev("[2] full indexer and both watched locks reach fixed height 40", async () => {
                clock.check();
                return {produced: clockHeight, index: await rpcDevCLient.getIndexerTip(), scripts: await lightClientRPC.getScripts()};
            }, s => s.produced > target.toNumber() && !!s.index && target.lte(s.index.blockNumber) && s.scripts.length === watched.length &&
                watched.every(w => s.scripts.some(r => r.scriptType === "lock" && r.script.codeHash === w.codeHash &&
                    r.script.hashType === w.hashType && r.script.args === w.args && target.lte(r.blockNumber))), 250);
            console.log("[2] fee fixed checkpoint", JSON.stringify({target: target.toNumber(), full: sync.produced, scripts: sync.scripts.map(s => s.blockNumber)}));
            const blockRange: [string, string] = [first.number, target.add(1).toHexString()];
            const page = await rpcDevCLient.getCells({script: miner.lockScript, scriptType: "lock", filter: {blockRange}}, "asc", "0x1");
            assert.equal(page.objects.length, 1, "[2] 全节点：固定范围内应有一笔矿工奖励");
            const funding = page.objects[0], point = funding.outPoint;
            const rewardBlock = await rpcDevCLient.getBlockByNumber(funding.blockNumber);
            const created = await rpcDevCLient.getTransaction(point.txHash);
            const live = await rpcDevCLient.getLiveCell(point, false);
            assert.equal(rewardBlock.transactions[0].hash, point.txHash, "[2] 全节点：所选输入应来自该块的 cellbase");
            assert.equal(created.txStatus.blockHash, rewardBlock.header.hash, "[2] 全节点：奖励应属于规范块");
            assert.equal(created.txStatus.status, "committed", "[2] 全节点：奖励交易应已确认");
            assert.equal(live.status, "live", "[2] 全节点：奖励输出应未花费");
            const known = await waitForDev("[2] light indexes the same reward " + point.txHash, async () => {
                clock.check();
                return light.get_transaction(point.txHash);
            }, tx => !!tx && !!tx.transaction && tx.tx_status.status === "committed" && tx.tx_status.block_hash === rewardBlock.header.hash);
            assert.equal(known.transaction.hash, point.txHash, "[2] 轻端：应认识选定奖励而非其他输入");
            console.log("[2] funding ready", {point, block: rewardBlock.header.number, receiver: receiverLock.args, scripts: sync.scripts.map(s => s.blockNumber)});

            // 3. 花同一奖励、支付同样的 100 CKB；1 shannon 应被明确拒绝，4640 shannons 应被接受并上链。
            const defaults = config.predefined.AGGRON4;
            const chainConfig = {...defaults, SCRIPTS: {...defaults.SCRIPTS, SECP256K1_BLAKE160: {
                ...defaults.SCRIPTS.SECP256K1_BLAKE160!, TX_HASH: genesis.transactions[1].hash,
            }}};
            const input = {outPoint: point, cellOutput: funding.output, data: funding.outputData, blockNumber: funding.blockNumber};
            const base = await commons.secp256k1Blake160.setupInputCell(helpers.TransactionSkeleton(), input, miner.address, {config: chainConfig});
            const amount = BI.from(100).mul(100000000), capacity = BI.from(input.cellOutput.capacity);
            const signedPayment = (fee: number) => {
                const outputs = [
                    {cellOutput: {lock: miner.lockScript, capacity: capacity.sub(amount).sub(fee).toHexString()}, data: "0x"},
                    {cellOutput: {lock: receiverLock, capacity: amount.toHexString()}, data: "0x"},
                ];
                const skeleton = commons.secp256k1Blake160.prepareSigningEntries(base.update("outputs", current => current.clear().push(...outputs)), {config: chainConfig});
                const entries = skeleton.get("signingEntries");
                assert.equal(entries.size, 1, "[3] 交易：同一奖励应只有一组签名");
                return helpers.sealTransaction(skeleton, [hd.key.signRecoverable(entries.first().message, ACCOUNT_PRIVATE)]);
            };
            const low = signedPayment(1), adequate = signedPayment(4640);
            assert.deepEqual(low.inputs, adequate.inputs, "[3] 对照交易：输入和 since 应完全相同");
            assert.deepEqual(low.outputs[1], adequate.outputs[1], "[3] 对照交易：收款输出应完全相同");
            const paidFee = (tx: typeof low) => capacity.sub(tx.outputs.reduce((n, o) => n.add(o.capacity), BI.from(0))).toNumber();
            assert.equal(paidFee(low), 1, "[3] 低费交易：输入减输出应为 1 shannon");
            assert.equal(paidFee(adequate), 4640, "[3] 正常交易：输入减输出应为 4640 shannons");
            await assert.rejects(() => lightClientRPC.sendTransaction(low), (error: Error) => {
                console.log("[3] low-fee rejection:", error.message);
                return /Transaction rejected by low fee rate/i.test(error.message);
            }, "[3] 轻端：应明确因费率过低拒绝，而非因输入未知或签名错误");
            const hash = await lightClientRPC.sendTransaction(adequate);
            assert.equal(hash, utils.ckbHash(blockchain.RawTransaction.pack(adequate)), "[3] 轻端：应接受同一输入的足额手续费交易");
            const receipt = await waitForDev("[3] full node commits adequate-fee transaction " + hash, async () => {
                clock.check();
                return rpcDevCLient.getTransaction(hash);
            }, tx => !!tx && tx.txStatus.status === "committed", 250);
            assert.deepEqual(receipt.transaction.inputs.map(i => i.previousOutput), [point], "[3] 全节点：上链交易应恰好花费选定奖励");
            assert.deepEqual(receipt.transaction.outputs[1].lock, receiverLock, "[3] 全节点：收款锁应与预期一致");
            assert.equal(receipt.transaction.outputs[1].capacity, amount.toHexString(), "[3] 全节点：收款金额应为 100 CKB");
            console.log("[3] adequate fee committed", {hash, block: receipt.txStatus.blockHash, point, fee: paidFee(adequate)});
        } finally {
            await clock.stop();
        }
    });
});
