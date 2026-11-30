const assert = require("node:assert/strict");
import {BI} from "@ckb-lumos/bi";
import {generateAccountFromPrivateKey} from "../../service/transfer";
import {ACCOUNT_PRIVATE, ACCOUNT_PRIVATE2, CKB_LIGHT_RPC_URL, lightClientRPC, rpcDevCLient} from "../../config/config";
import {cleanAllEnv, miner_block, startEnv, transferDevService} from "../../service/CkbDevService";
import {waitForDev, waitDevScripts} from "../../service/devWait";
import {request} from "../../service";

describe("minFeeVerifier", function () {
    this.timeout(30 * 60_000);

    it("fee too low", async () => {
        // 1. 启动一个 dev CKB 和连接它的一个轻客户端，登记矿工和收款脚本。
        // 2. 停止出块后，从全节点固定一个已确认的矿工奖励，并确认轻端认识同一输入。
        // 3. 花同一输入：1 shannon 手续费应被轻端拒绝，4640 shannons 应被接受并上链。

        // 1. 启动一个 dev CKB 和连接它的一个轻客户端，登记矿工和收款脚本。
        await cleanAllEnv();
        await startEnv();
        const miner = generateAccountFromPrivateKey(ACCOUNT_PRIVATE);
        const receiver = generateAccountFromPrivateKey(ACCOUNT_PRIVATE2);
        await lightClientRPC.setScripts([miner, receiver].map(account => ({
            script: account.lockScript, scriptType: "lock" as const, blockNumber: "0x0",
        })));

        // 2. 停止出块后，从全节点固定一个已确认的矿工奖励，并确认轻端认识同一输入。
        await miner_block();
        const tip = await rpcDevCLient.getTipHeader();
        await waitForDev("full-node indexer at stationary tip", () => rpcDevCLient.getIndexerTip(),
            row => !!row && row.blockHash === tip.hash);
        const search = {script: miner.lockScript, scriptType: "lock" as const};
        const page = await rpcDevCLient.getCells(search, "asc", "0x1");
        assert.equal(page.objects.length, 1, "[2] 全节点：应有一笔可用的矿工奖励");
        const funding = page.objects[0];
        const point = funding.outPoint;
        const created = await rpcDevCLient.getTransaction(point.txHash);
        const live = await rpcDevCLient.getLiveCell(point, false);
        assert.equal(created.txStatus.status, "committed", "[2] 全节点：奖励交易应已确认");
        assert.equal(live.status, "live", "[2] 全节点：奖励输出应可花费");
        await waitDevScripts(BI.from(tip.number));
        const known = await waitForDev(`light recognizes reward ${point.txHash}:${point.index}`,
            () => request(1, CKB_LIGHT_RPC_URL, "get_transaction", [point.txHash]),
            tx => !!tx && tx.tx_status.status === "committed" && tx.tx_status.block_hash === created.txStatus.blockHash);
        assert.equal(known.transaction.hash, point.txHash, "[2] 轻客户端：已索引的应是所选奖励交易");

        // 3. 花同一输入：1 shannon 手续费应被轻端拒绝，4640 shannons 应被接受并上链。
        const payment = {from: miner.address, to: receiver.address, amount: BI.from(100).toHexString(),
            privKey: ACCOUNT_PRIVATE, lightMode: true, lightNotInstallCellMode: true,
            inputCells: [{outPoint: point, cellOutput: funding.output, data: funding.outputData, blockNumber: funding.blockNumber}]};
        await assert.rejects(() => transferDevService.transfer({...payment, fee: 1}), /Transaction rejected by low fee rate/,
            "[3] 轻客户端：认识输入后，1 shannon 应因费率过低被拒绝");
        const hash = await transferDevService.transfer({...payment, fee: 4640});
        await waitForDev("full node received adequate-fee transaction", () => rpcDevCLient.getTransaction(hash),
            tx => !!tx && ["pending", "proposed"].includes(tx.txStatus.status));
        await miner_block();
        const confirmed = await rpcDevCLient.getTransaction(hash);
        assert.equal(confirmed.txStatus.status, "committed", "[3] 全节点：提高手续费后交易应上链");
        assert.deepEqual(confirmed.transaction.inputs[0].previousOutput, point, "[3] 全节点：上链交易应花费同一奖励");
    });
});
