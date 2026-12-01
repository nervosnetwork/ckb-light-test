import {waitDevScripts, waitForDev} from "../../service/devWait";
import {
    cleanAllEnv,
    cleanAndRestartCkbLightClientEnv,
    compare_cells_result,
    cut_miner_and_wait_lightClient_sync, miner_block,
    miner_block_until_number, startEnv, transferDevService
} from "../../service/CkbDevService";
import {expect} from "chai";
import {generateAccountFromPrivateKey, transfer} from "../../service/transfer";
import {
    ACCOUNT_PRIVATE,
    ACCOUNT_PRIVATE2,
    CKB_DEV_RPC_INDEX_URL,
    CKB_DEV_RPC_URL, CKB_LIGHT_RPC_URL, lightClientRPC,
    rpcDevCLient, script
} from "../../config/config";
import {BI} from "@ckb-lumos/bi";
import {checkScriptsInLightClient, getCellsCapacityRequest} from "../../service/lightService";
import {Sleep} from "../../service/util";

describe('rollback', function () {

    // Manual test-roll-back keeps all three scenarios from the historical roll-back suite.
    // The regular PR test-dev retains its shorter fork and its one pre-existing skip.
    const historical = process.env.CKB_ROLLBACK_PROFILE === "historical";
    const deepRollback = historical ? it : it.skip;
    this.timeout(10000000)
    let miner = generateAccountFromPrivateKey(ACCOUNT_PRIVATE)
    let acc2 = generateAccountFromPrivateKey(ACCOUNT_PRIVATE2);

    before(async () => {
      await cleanAllEnv();
      await startEnv();
      await Sleep(3000);
    })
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
        if (historical) await cleanAndRestartCkbLightClientEnv()
        await miner_block_until_number(1050)
        await initLightClient()
        const result = await compare_cells_result(miner.lockScript)
        if (historical) await cut_miner_and_wait_lightClient_sync(13, 14)
        else await cut_miner_and_wait_lightClient_sync(3, 5)
        const result2 = await compare_cells_result(miner.lockScript)
        expect(result).to.be.equal(true)
        expect(result2).to.be.equal(true)
        if (!historical) {
            await miner_block()
            await waitDevScripts(BI.from(await rpcDevCLient.getTipBlockNumber()))
        }
    })

    deepRollback("cut 300 ,miner 400,check roll back", async () => {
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
        if (historical) await miner_block_until_number(1500)
        await cleanAndRestartCkbLightClientEnv()
        await Sleep(3000);
        await initLightClient()
        if (!historical) await miner_block()
        for (let i = 0; i < 2; i++) {
            await transfer_cut_and_wait_light_sync(historical ? 900 : 80)
            if (historical) {
                const tip = await rpcDevCLient.getTipHeader()
                await waitForDev("built-in indexer follows the replacement chain", () => rpcDevCLient.getIndexerTip(),
                    index => !!index && index.blockHash === tip.hash)
            }
            await compare_cells_result(miner.lockScript)
            await compare_cells_result(acc2.lockScript)
            const result = await getCapMsg()
            console.log("result:", result)
            expect(result.acc2_light).to.be.equal(result.acc2_index)
        }
    })

    async function getCapMsg() {
        const acc1Index = await getCellsCapacityRequest(
            {
                script: miner.lockScript,
                scriptType: "lock",
            }, CKB_DEV_RPC_INDEX_URL)
        const accLight = await getCellsCapacityRequest(
            {
                script: miner.lockScript,
                scriptType: "lock",
            }, CKB_LIGHT_RPC_URL)

        const acc2Index = await getCellsCapacityRequest({
            script: acc2.lockScript,
            scriptType: "lock",

        }, CKB_DEV_RPC_INDEX_URL)
        const acc2Light = await getCellsCapacityRequest({
            script: acc2.lockScript,
            scriptType: "lock",
        }, CKB_LIGHT_RPC_URL)
        return {
            miner_Index: BI.from(acc1Index.capacity).toNumber(),
            miner_light: BI.from(accLight.capacity).toNumber(),
            acc2_index: BI.from(acc2Index.capacity).toNumber(),
            acc2_light: BI.from(acc2Light.capacity).toNumber()
        }
    }


    async function transfer_cut_and_wait_light_sync(transfer_num: number) {
        await miner_block()
        let begin_tip_num = await rpcDevCLient.getTipBlockNumber()
        let tx = await transferDevService.transfer({
            from: miner.address,
            to: acc2.address,
            amount: BI.from(transfer_num).toHexString(),
            privKey: ACCOUNT_PRIVATE,
        })

        await miner_block()
        await miner_block()
        const committed = await waitForDev(`full node commits transfer ${tx}`, () => rpcDevCLient.getTransaction(tx),
            entry => !!entry && entry.txStatus.status === "committed");
        expect(committed.transaction.hash).to.equal(tx)
        let tip = await rpcDevCLient.getTipBlockNumber()
        await waitDevScripts(BI.from(tip))
        const cap1 = await getCellsCapacityRequest({
            script: acc2.lockScript,
            scriptType: "lock",
        })
        console.log("account 2 cap:", BI.from(cap1.capacity).toNumber())
        const end_tip_num = await rpcDevCLient.getTipBlockNumber()
        let cut_num = BI.from(end_tip_num).sub(begin_tip_num).toNumber()
        await cut_miner_and_wait_lightClient_sync(cut_num, cut_num + 10)
    }

});
