import {waitDevScripts, waitForDev} from "../../service/devWait";
import {
    cleanAllEnv,
    cleanAndRestartCkbLightClientEnv,
    compare_cells_result,
    cut_miner_and_wait_lightClient_sync, mineBatch,
    miner_block_until_number, startDevFullNode, startDevLightClient, startEnv
} from "../../service/CkbDevService";
import {expect} from "chai";
import {generateAccountFromPrivateKey} from "../../service/transfer";
import {commons, config, hd, helpers} from "@ckb-lumos/lumos";
import {randomBytes} from "crypto";
import {
    ACCOUNT_PRIVATE,
    ACCOUNT_PRIVATE2,
    CKB_DEV_RPC_INDEX_URL,
    CKB_DEV_RPC_URL, FeeRate, lightClientRPC, rpcDevCLient
} from "../../config/config";
import {BI} from "@ckb-lumos/bi";
import {checkScriptsInLightClient} from "../../service/lightService";
import {Sleep} from "../../service/util";

import {LightClientRPC} from "@ckb-lumos/light-client";
import {request} from "../../service";

const assert = require("node:assert/strict");

type AwaitedScripts = import("@ckb-lumos/light-client/lib/type").LightClientScript[];

// A test owns exactly one mining command at a time. stop() also drains a tick that already started.
function startSerialClock(periodMs: number, tick: () => Promise<void>) {
    let stopped = false, failed = false, failure: unknown, running = Promise.resolve();
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
        timer = setTimeout(() => {
            running = tick().then(() => { if (!stopped) schedule(); }, err => { failed = true; failure = err; });
        }, periodMs);
    }
    function check() { if (failed) throw failure; }
    schedule();
    return {check, async stop() { stopped = true; clearTimeout(timer); await running; check(); }};
}

// Only pagination bookkeeping is shared. The caller selects the node, range, and actual RPC.
async function collectOutPoints(read: (cursor?: string) => Promise<{objects: any[], lastCursor: string}>) {
    const out: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
        const page = await read(cursor);
        if (!page.objects.length) return out;
        for (const cell of page.objects) out.push(cell.outPoint.txHash + ":" + cell.outPoint.index);
        assert.ok(page.lastCursor && !seen.has(page.lastCursor), "get_cells 应返回尚未使用过的续页游标");
        seen.add(page.lastCursor);
        cursor = page.lastCursor;
    }
}


describe('rollback', function () {

    // Manual test-roll-back keeps all three scenarios from the historical roll-back suite.
    // The regular PR test-dev retains its shorter fork and its one pre-existing skip.
    const historical = process.env.CKB_ROLLBACK_PROFILE === "historical";
    const deepRollback = historical ? it : it.skip;
    this.timeout(10000000)
    let miner = generateAccountFromPrivateKey(ACCOUNT_PRIVATE)
    let acc2 = generateAccountFromPrivateKey(ACCOUNT_PRIVATE2);

    // Preserve the original suite setup when a different rollback case is run by itself.
    let pairStarted = false;
    async function ensureLegacyPair() {
        if (pairStarted) return;
        await cleanAllEnv();
        await startEnv();
        await Sleep(3000);
        pairStarted = true;
    }
    async function initLightClient() {
        if (!(await checkScriptsInLightClient([miner.lockScript, acc2.lockScript]))) {
            await lightClientRPC.setScripts([
                {
                    script: miner.lockScript,
                    scriptType: "lock",
                    blockNumber: "0x0"
                },
                {
                    script: acc2.lockScript,
                    scriptType: "lock",
                    blockNumber: "0x0"
                }
            ])
        }

        let tip_num = await rpcDevCLient.getTipBlockNumber()
        await waitDevScripts(BI.from(tip_num))
    }

    it("cut 10 ,miner 11 ,check rollback succ", async () => {
        // 1. 单独启动全节点，挖到 1050；轻端连接前没有 peer。
        // 2. 轻端连入后同一个全节点每 10 秒出一块；两条脚本应追过接入时的链尖，cell 与全节点一致。
        // 3. 以轻端已经看到的旧块为见证，串行截链、重挖，旧块应被替换。
        // 4. 同一个全节点继续定时出块；轻端应索引替换链，cell 与全节点一致。

        // 1. 单独启动全节点，挖到 1050；轻端连接前没有 peer。
        await cleanAllEnv();
        await startDevFullNode();
        let height = BI.from(await rpcDevCLient.getTipBlockNumber()).toNumber();
        while (height < 1050) {
            await mineBatch(Math.min(40, 1050 - height));
            const next = BI.from(await rpcDevCLient.getTipBlockNumber()).toNumber();
            assert.ok(next > height, "[1] 全节点：矿工退出后规范链应前进");
            height = next;
        }
        const beforeConnect = await rpcDevCLient.getTipHeader();
        const peersBefore = await rpcDevCLient.getPeers();
        assert.equal(BI.from(beforeConnect.number).toNumber(), 1050, "[1] 全节点：接入前链尖应为 1050");
        assert.deepEqual(peersBefore, [], "[1] 全节点：接入前不应有 peer");
        const fullNode = await rpcDevCLient.localNodeInfo();
        console.log("[1] before light start", {height: beforeConnect.number, hash: beforeConnect.hash, peers: peersBefore.length});

        // 2. 轻端连入后同一个全节点每 10 秒出一块；两条脚本应追过接入时的链尖，cell 与全节点一致。
        await startDevLightClient(fullNode.nodeId);
        pairStarted = true;
        const locks = [miner.lockScript, acc2.lockScript];
        const indexRpc = new LightClientRPC(CKB_DEV_RPC_INDEX_URL);
        const startClock = () => startSerialClock(10_000, async () => {
            await mineBatch(1);
            const tip = await rpcDevCLient.getTipHeader();
            console.log("[clock] mined", tip.number, tip.hash);
        });
        let clock = startClock();
        // Compare the same immutable height range on both RPCs, never the two independently moving tips.
        const range = (through: BI): [string, string] => ["0x0", through.add(1).toHexString()];
        const readScripts = () => { clock.check(); return lightClientRPC.getScripts(); };
        const caughtUp = (rows: AwaitedScripts, target: BI) => rows.length === locks.length &&
            locks.every(lock => rows.some(r => r.scriptType === "lock" && r.script.codeHash === lock.codeHash &&
                r.script.hashType === lock.hashType && r.script.args === lock.args && BI.from(r.blockNumber).gte(target)));
        try {
            await lightClientRPC.setScripts(locks.map(script => ({script, scriptType: "lock" as const, blockNumber: "0x0"})));
            const firstTarget = BI.from(beforeConnect.number).add(1);
            // A fresh SQLite store was still receiving the first ~1k matched bodies at 5 min.
            // Only this initial scan gets 8 min; new tips never reset the deadline.
            const pre = await waitForDev("[2] watched scripts reach " + firstTarget.toNumber(), readScripts,
                rows => caughtUp(rows, firstTarget), 1000, 8 * 60_000);
            const fullAtPre = await rpcDevCLient.getTipHeader();
            assert.ok(BI.from(fullAtPre.number).gte(firstTarget), "[2] 全节点：接入后至少应实际再出一块");
            await waitForDev("[2] full indexer at first target", () => rpcDevCLient.getIndexerTip(),
                tip => !!tip && BI.from(tip.blockNumber).gte(firstTarget));
            const preSearch = {script: miner.lockScript, scriptType: "lock" as const, filter: {blockRange: range(firstTarget)}};
            const preExpected = await collectOutPoints(cursor => indexRpc.getCells(preSearch, "asc", "0x1ff", cursor));
            const preActual = await collectOutPoints(cursor => lightClientRPC.getCells(preSearch, "asc", "0x1ff", cursor));
            assert.ok(preExpected.length > 0, "[2] 全节点：矿工锁应有已确认的输出");
            assert.deepEqual(preActual, preExpected, "[2] 轻端：原链固定范围的所有 out point 应与全节点一致");
            console.log("[2] scripts caught up", {target: firstTarget.toNumber(), scripts: pre.map(s => s.blockNumber), cells: preActual.length});

            // 3. 以轻端已经看到的旧块为见证，串行截链、重挖，旧块应被替换。
            const depth = historical ? 13 : 3, replacementCount = historical ? 14 : 5;
            const witness = await waitForDev("[3] light has seen a block that the cut will remove", async () => {
                clock.check();
                const light = await lightClientRPC.getTipHeader();
                const full = await rpcDevCLient.getTipHeader();
                const canonical = await rpcDevCLient.getBlockHash(light.number);
                return {light, full, canonical};
            }, x => x.light.hash === x.canonical && BI.from(x.full.number).sub(x.light.number).lt(depth - 1));
            // Drain the single writer before selecting the fork point; no timer can race truncate.
            await clock.stop();
            const oldTip = await rpcDevCLient.getTipHeader();
            const forkHeight = BI.from(oldTip.number).sub(depth);
            assert.ok(BI.from(witness.light.number).gt(forkHeight), "[3] 轻端：已看到的旧块必须位于被截掉的区间");
            const forkHash = await rpcDevCLient.getBlockHash(forkHeight.toHexString());
            await request(3, CKB_DEV_RPC_URL, "truncate", [forkHash]);
            const afterCut = await rpcDevCLient.getTipHeader();
            assert.equal(afterCut.hash, forkHash, "[3] 全节点：截链后链尖应为选择的祖先");
            await mineBatch(replacementCount);
            const replacement = await rpcDevCLient.getTipHeader();
            assert.equal(BI.from(replacement.number).toNumber(), forkHeight.add(replacementCount).toNumber(), "[3] 全节点：替换链高度应符合重挖块数");
            const newHash = await rpcDevCLient.getBlockHash(witness.light.number);
            assert.notEqual(newHash, witness.light.hash, "[3] 全节点：同高度的新规范块应不同于轻端看到的旧块");
            console.log("[3] replaced old block", {height: witness.light.number, old: witness.light.hash, now: newHash, replacement: replacement.number});

            // 4. 同一个全节点继续定时出块；轻端应索引替换链，cell 与全节点一致。
            clock = startClock();
            const postTarget = BI.from(replacement.number).add(1);
            const post = await waitForDev("[4] watched scripts reach replacement height " + postTarget.toNumber(), readScripts, rows => caughtUp(rows, postTarget));
            await waitForDev("[4] full indexer on replacement range", () => rpcDevCLient.getIndexerTip(),
                tip => !!tip && BI.from(tip.blockNumber).gte(postTarget));
            const postSearch = {script: miner.lockScript, scriptType: "lock" as const, filter: {blockRange: range(postTarget)}};
            const postExpected = await collectOutPoints(cursor => indexRpc.getCells(postSearch, "asc", "0x1ff", cursor));
            const postActual = await collectOutPoints(cursor => lightClientRPC.getCells(postSearch, "asc", "0x1ff", cursor));
            assert.deepEqual(postActual, postExpected, "[4] 轻端：替换链固定范围的所有 out point 应与全节点一致");
            console.log("[4] replacement scripts caught up", {target: postTarget.toNumber(), scripts: post.map(s => s.blockNumber), cells: postActual.length});
            if (!historical) {
                // Retain the regular profile's additional 40-block follow-up as a serialized burst.
                await clock.stop();
                await mineBatch(40);
                const extraTarget = BI.from(await rpcDevCLient.getTipBlockNumber());
                clock = startClock();
                await waitForDev("[4] watched scripts after the extra 40 blocks", readScripts, rows => caughtUp(rows, extraTarget));
            }
        } finally {
            await clock.stop();
        }
    })

    deepRollback("cut 300 ,miner 400,check roll back", async () => {
        await ensureLegacyPair()
        await cleanAndRestartCkbLightClientEnv()
        await miner_block_until_number(500)
        await initLightClient()
        const result = await compare_cells_result(miner.lockScript)
        await cut_miner_and_wait_lightClient_sync(300, 400)
        const tip = await rpcDevCLient.getTipHeader()
        await waitForDev("built-in indexer follows the replacement chain", () => rpcDevCLient.getIndexerTip(),
            index => !!index && index.blockHash === tip.hash)
        const result2 = await compare_cells_result(miner.lockScript)
        expect(result).to.be.equal(true)
        expect(result2).to.be.equal(true)
    })

    it("transfer roll back ", async () => {
        // 1. 保持同一全节点运行；在重启轻端前记录规范链检查点并开启定时出块。
        // 2. 重启轻端并从创世登记矿工锁和本轮收款锁；两把锁都追到固定检查点后才可转账。
        // 3. 分两轮各花一笔不同的奖励；全节点应确认转账，轻端应先看到旧块里的收款输出。
        // 4. 每轮截回转账前再挖更长的链；旧块应被替换，两端的 cell 集合及收款容量应一致。

        // 1. 保持同一全节点运行；在重启轻端前记录规范链检查点并开启定时出块。
        if (!pairStarted) {
            await cleanAllEnv();
            await startDevFullNode();
            const node = await rpcDevCLient.localNodeInfo();
            await startDevLightClient(node.nodeId);
            pairStarted = true;
        }
        // Standalone runs must also restart against a long chain, not an empty one.
        const warmHeight = historical ? 1500 : 1050;
        let beforeRestart = await rpcDevCLient.getTipHeader();
        while (BI.from(beforeRestart.number).lt(warmHeight)) {
            const prev = BI.from(beforeRestart.number).toNumber();
            await mineBatch(Math.min(40, warmHeight - prev));
            beforeRestart = await rpcDevCLient.getTipHeader();
            assert.ok(BI.from(beforeRestart.number).gt(prev), `[1] 全节点：预挖后应超过 ${prev}`);
        }
        const target = BI.from(beforeRestart.number);
        const receiver = {...miner.lockScript, args: "0x" + randomBytes(20).toString("hex")};
        const locks = [miner.lockScript, receiver];
        const indexed = (rows: AwaitedScripts, height: BI) => rows.length === locks.length && locks.every(lock =>
            rows.some(r => r.scriptType === "lock" && r.script.codeHash === lock.codeHash &&
                r.script.hashType === lock.hashType && r.script.args === lock.args && height.lte(r.blockNumber)));
        let produced = target;
        const startClock = () => startSerialClock(5_000, async () => {
            await mineBatch(1);
            produced = BI.from(await rpcDevCLient.getTipBlockNumber());
        });
        console.log("[1] transfer before restart", JSON.stringify({target: target.toNumber(), hash: beforeRestart.hash, receiver: receiver.args}));
        let clock = startClock();
        try {
            // 2. 重启轻端并从创世登记矿工锁和本轮收款锁；两把锁都追到固定检查点后才可转账。
            await cleanAndRestartCkbLightClientEnv();
            await lightClientRPC.setScripts(locks.map(script => ({script, scriptType: "lock" as const, blockNumber: "0x0"})));
            const readScripts = () => { clock.check(); return lightClientRPC.getScripts(); };
            // Retry only SQLite's explicit snapshot-invalidation response, from page one.
            // Data mismatches and all other RPC errors still fail the case immediately.
            const readSnapshot = async <T>(label: string, read: () => Promise<T>): Promise<T> => {
                const result = await waitForDev(label, async (): Promise<{value?: T, retry?: string}> => {
                    try { return {value: await read()}; } catch (error) {
                        if (!(error instanceof Error) || !error.message.includes('"code":-32602') ||
                            !error.message.includes("canonical_state:retry: chain or watched index changed during query")) throw error;
                        console.log(label, error.message);
                        return {retry: error.message};
                    }
                }, r => r.retry === undefined, 250, 15_000);
                return result.value!;
            };
            const ready = await waitForDev(`[2] both transfer locks reach pre-restart height ${target.toNumber()}`, readScripts,
                rows => produced.gt(target) && indexed(rows, target), 1000, (historical ? 12 : 8) * 60_000);
            const canonical = await rpcDevCLient.getBlockHash(beforeRestart.number);
            assert.equal(canonical, beforeRestart.hash, "[2] 全节点：重启轻端后检查点仍应在规范链上");
            console.log("[2] transfer restart checkpoint reached", JSON.stringify({target: target.toNumber(),
                full: produced.toNumber(), scripts: ready.map(r => BI.from(r.blockNumber).toNumber())}));

            // 3. 分两轮各花一笔不同的奖励；全节点应确认转账，轻端应先看到旧块里的收款输出。
            const amount = BI.from(historical ? 900 : 80).mul(100000000);
            const funding = await rpcDevCLient.getCells({script: miner.lockScript, scriptType: "lock",
                filter: {blockRange: ["0x1", beforeRestart.number]}}, "asc", "0x2");
            assert.equal(funding.objects.length, 2, "[3] 全节点：检查点前应有两笔独立的矿工奖励");
            const genesis = await rpcDevCLient.getBlockByNumber("0x0");
            const defaults = config.predefined.AGGRON4;
            const chain = {...defaults, SCRIPTS: {...defaults.SCRIPTS, SECP256K1_BLAKE160: {
                ...defaults.SCRIPTS.SECP256K1_BLAKE160!, TX_HASH: genesis.transactions[1].hash,
            }}};
            const fullIndex = new LightClientRPC(CKB_DEV_RPC_INDEX_URL);
            for (let i = 0; i < funding.objects.length; i++) {
                const round = i + 1, cell = funding.objects[i];
                const reward = await rpcDevCLient.getBlockByNumber(cell.blockNumber);
                assert.equal(reward.transactions[0].hash, cell.outPoint.txHash, `[3] 第 ${round} 轮输入：应来自该块的 cellbase`);
                const input = {outPoint: cell.outPoint, cellOutput: cell.output, data: cell.outputData, blockNumber: cell.blockNumber};
                const base = await commons.secp256k1Blake160.setupInputCell(helpers.TransactionSkeleton(), input, miner.address, {config: chain});
                const change = BI.from(cell.output.capacity).sub(amount).sub(FeeRate.NORMAL);
                const outputs = [{cellOutput: {lock: miner.lockScript, capacity: change.toHexString()}, data: "0x"},
                    {cellOutput: {lock: receiver, capacity: amount.toHexString()}, data: "0x"}];
                const skeleton = commons.secp256k1Blake160.prepareSigningEntries(base.update("outputs", xs => xs.clear().push(...outputs)), {config: chain});
                const tx = helpers.sealTransaction(skeleton, [hd.key.signRecoverable(skeleton.get("signingEntries").first().message, ACCOUNT_PRIVATE)]);
                await clock.stop(); // Drain the timer before choosing the fork or running a batch miner.
                const fork = await rpcDevCLient.getTipHeader();
                const hash = await rpcDevCLient.sendTransaction(tx, "passthrough");
                await mineBatch(40);
                await mineBatch(40);
                clock = startClock();
                const committed = await waitForDev("[3] full node commits transfer " + hash, () => {
                    clock.check(); return rpcDevCLient.getTransaction(hash);
                }, r => !!r && r.txStatus.status === "committed");
                const old = await rpcDevCLient.getHeader(committed.txStatus.blockHash);
                assert.ok(BI.from(old.number).gt(fork.number), `[3] 转账 ${hash}：确认块应位于待截区间`);
                const oldRange: [string, string] = [old.number, BI.from(old.number).add(1).toHexString()];
                const oldSearch = {script: receiver, scriptType: "lock" as const, filter: {blockRange: oldRange}};
                // Preserve the original pre-cut sync check for the whole mined branch, not just the block containing the transfer.
                const oldTarget = BI.from(await rpcDevCLient.getTipBlockNumber());
                await waitForDev("[3] both locks index old branch through " + oldTarget.toNumber(), readScripts, rows => indexed(rows, oldTarget));
                await clock.stop();
                const oldTip = await rpcDevCLient.getTipHeader();
                const observed = await readSnapshot("[3] read old transfer " + hash, () =>
                    collectOutPoints(cursor => lightClientRPC.getCells(oldSearch, "asc", "0x10", cursor)));
                assert.deepEqual(observed, [hash + ":0x1"], `[3] 轻端：截链前应看到转账 ${hash} 的收款输出`);

                // 4. 每轮截回转账前再挖更长的链；旧块应被替换，两端的 cell 集合及收款容量应一致。
                await request(3, CKB_DEV_RPC_URL, "truncate", [fork.hash]);
                let head = await rpcDevCLient.getTipHeader();
                assert.equal(head.hash, fork.hash, `[4] 第 ${round} 轮：截链后应回到转账前保存的祖先`);
                const replacement = BI.from(oldTip.number).add(10);
                while (BI.from(head.number).lt(replacement)) {
                    const prev = BI.from(head.number);
                    await mineBatch(Math.min(40, replacement.sub(prev).toNumber()));
                    head = await rpcDevCLient.getTipHeader();
                    assert.ok(BI.from(head.number).gt(prev), `[4] 第 ${round} 轮：替换链应超过 ${prev.toNumber()}`);
                }
                const replacementHash = await rpcDevCLient.getBlockHash(old.number);
                assert.notEqual(replacementHash, old.hash, `[4] 转账 ${hash}：原确认块应已被替换`);
                clock = startClock();
                const fullIndexTip = await waitForDev("[4] full indexer covers replacement for " + hash, () => rpcDevCLient.getIndexerTip(),
                    tip => !!tip && replacement.lte(tip.blockNumber));
                const proved = await waitForDev("[4] canonical light proof and both locks cover replacement for " + hash, async () => {
                    clock.check();
                    const tip = await lightClientRPC.getTipHeader();
                    return {tip, canonical: await rpcDevCLient.getBlockHash(tip.number), scripts: await lightClientRPC.getScripts()};
                }, state => state.tip.hash === state.canonical && replacement.lte(state.tip.number) && indexed(state.scripts, replacement));
                // Every query below ends at the already-indexed replacement height. Drain the miner for pagination;
                // do not turn a later timer block into a new sync target on a now-stationary chain.
                await clock.stop();
                const readTip = await rpcDevCLient.getTipHeader();
                const fixedHash = await rpcDevCLient.getBlockHash(replacement.toHexString());
                assert.equal(fixedHash, head.hash, `[4] 第 ${round} 轮：分页前替换链检查点应仍是同一块`);
                const range: [string, string] = ["0x0", replacement.add(1).toHexString()];
                for (const script of locks) {
                    const search = {script, scriptType: "lock" as const, filter: {blockRange: range}};
                    const expected = await collectOutPoints(cursor => fullIndex.getCells(search, "asc", "0x1ff", cursor));
                    const actual = await readSnapshot(`[4] read replacement cells for ${script.args}`, () =>
                        collectOutPoints(cursor => lightClientRPC.getCells(search, "asc", "0x1ff", cursor)));
                    assert.deepEqual(actual, expected, `[4] 第 ${round} 轮锁 ${script.args}：替换链范围内所有 out point 应与全节点一致`);
                }
                const search = {script: receiver, scriptType: "lock" as const, filter: {blockRange: range}};
                const expected = await rpcDevCLient.getCellsCapacity(search);
                const actual = await readSnapshot("[4] read replacement receiver capacity", () => lightClientRPC.getCellsCapacity(search));
                assert.equal(actual.capacity, expected.capacity, `[4] 第 ${round} 轮：收款容量应与全节点规范链一致`);
                console.log("[4] transfer rollback verified", JSON.stringify({round, hash, old: old.hash, replacementHash,
                    fork: fork.number, target: replacement.toNumber(), fixedHash, readTip: BI.from(readTip.number).toNumber(),
                    index: BI.from(fullIndexTip.blockNumber).toNumber(), proof: BI.from(proved.tip.number).toNumber(),
                    lightHash: proved.tip.hash, canonicalProofHash: proved.canonical,
                    scriptHeights: proved.scripts.map(r => BI.from(r.blockNumber).toNumber()), capacity: actual.capacity}));
            }
        } finally {
            await clock.stop();
        }
    })

});
