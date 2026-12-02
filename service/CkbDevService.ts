import {waitDevScripts} from "./devWait";
import {
    ACCOUNT_PRIVATE, CKB_DEV_PATH,
    CKB_DEV_RPC_INDEX_URL,
    CKB_DEV_RPC_URL,
    CKB_LIGHT_RPC_URL,
    rpcDevCLient
} from "../config/config";
import {BI} from "@ckb-lumos/bi";
import {request} from "./index";
import {getCellsByRange} from "./txService";
import {generateAccountFromPrivateKey, TransferService} from "./transfer";
import {execFile} from "child_process";
import {resolve} from "path";

import {Sleep} from "./util";
import {getCellsCapacityRequest} from "./lightService";
import {Script} from "@ckb-lumos/base";

const runFile = require("util").promisify(execFile);

export const transferDevService = new  TransferService(CKB_DEV_RPC_URL,CKB_DEV_RPC_INDEX_URL)

export async function cut_miner_and_wait_lightClient_sync(cut_num: number, miner_num: number) {
    const before_cut_tip_height = await rpcDevCLient.getTipBlockNumber()
    if (BI.from(before_cut_tip_height).toNumber() < cut_num) {
        await miner_block_number(cut_num - BI.from(before_cut_tip_height).toNumber())
    }
    await cut_number(cut_num)
    await miner_block_number(miner_num)
    let tip_num = await rpcDevCLient.getTipBlockNumber()
    await waitDevScripts(BI.from(tip_num))
}

export async function compare_cells_result(scriptObject1: Script) {
    let compare = true;
    const indexCells = await getCellsMsg(scriptObject1, CKB_DEV_RPC_INDEX_URL)

    const lightCells = await getCellsMsg(scriptObject1, CKB_LIGHT_RPC_URL)
    // get indexCells but not in light
    const indexNotInLightCells = indexCells.filter(cell => !lightCells.some(lightCell => {
        return lightCell.blockNumber == cell.blockNumber &&
            lightCell.outPoint?.txHash == cell.outPoint?.txHash
    }))

    // get lightCells but not in index
    const lightNotInIndexCells = lightCells.filter(cell => !indexCells.some(indexCell => {
        return indexCell.blockNumber == cell.blockNumber &&
            indexCell.outPoint?.txHash == cell.outPoint?.txHash
    }))
    if (indexNotInLightCells.length != 0) {

        compare = false
        console.log("indexNotInLightCells")
        indexNotInLightCells.forEach(cell => {
            console.log(
                "blockNum:", BI.from(cell.blockNumber).toNumber(),
                " hash:", cell.outPoint?.txHash,
                " index:", cell.outPoint?.index
            )
        })

    }
    if (lightNotInIndexCells.length != 0) {
        compare = false
        console.log("lightNotInIndexCells")
        lightNotInIndexCells.forEach(cell => {
            console.log(
                "blockNum:", BI.from(cell.blockNumber).toNumber(),
                " hash:", cell.outPoint?.txHash,
                " index:", cell.outPoint?.index
            )
        })
    }
    return compare
}

export async function cut_number(cut_number: number) {
    const tip_number = BI.from(await rpcDevCLient.getTipBlockNumber()).toNumber()
    const reset_num = tip_number - cut_number
    return truncate_to_block(reset_num)
}
export async function truncate_to_block(block_number:number){
    const hash = await rpcDevCLient.getBlockHash(BI.from(block_number).toHexString())
    await truncate(CKB_DEV_RPC_URL, hash)
}

export async function truncate(url, hash: string) {
    await request(100, url, "truncate", [hash])
}

export async function miner_block_until_number(end_number: number) {

    let tip = BI.from(await rpcDevCLient.getTipBlockNumber()).toNumber();
    while (tip < end_number) {
        await mineBatch(Math.min(40, end_number - tip));
        const next = BI.from(await rpcDevCLient.getTipBlockNumber()).toNumber();
        if (next <= tip) throw new Error(`Miner exited but CKB did not advance: before=${tip} after=${next}`);
        tip = next;
    }
}

export async function miner_block_number(height: number) {
    const begin_number = BI.from(await rpcDevCLient.getTipBlockNumber()).toNumber()
    const end_number = begin_number + height
    await miner_block_until_number(end_number)
}

export async function getCellsMsg(scriptObject1: Script, url: string) {
    const tip_number = await rpcDevCLient.getTipBlockNumber();
    let cells = await getCellsByRange(scriptObject1, "lock", undefined, url, ["0x0", BI.from(tip_number).toHexString()])
    cells.forEach(tx => console.log(
        "blockNum:", BI.from(tx.blockNumber).toNumber(),
        " hash:", tx.outPoint?.txHash,
        " index:", tx.outPoint?.index
    ))
    return cells

}



// Wait for the actual miner process to exit. Killing a shell after two seconds
// left its child producing blocks while the tests chose a tip or truncated it.
export async function mineBatch(blocks: number) {
    await runFile(resolve(CKB_DEV_PATH, "ckb"), ["miner", "-C", "dev", "-l", String(blocks)], {
        cwd: CKB_DEV_PATH, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
}

export async function miner_block() {
    await mineBatch(40);
}

const devServices = "scripts/ci/legacy-dev-services.sh";
export async function cleanAndRestartCkbLightClientEnv() {
    await runFile("sh", [devServices, "restart-light"], {timeout: 180_000});
}
export async function cleanAllEnv() {
    await runFile("sh", [devServices, "reset"], {timeout: 180_000});
}
export async function startDevFullNode() {
    await runFile("sh", [devServices, "start-full"], {timeout: 180_000});
}
export async function startDevLightClient(bootnodeId: string) {
    await runFile("sh", [devServices, "start-light", bootnodeId], {timeout: 180_000});
}
export async function startEnv() {
    await runFile("sh", [devServices, "start"], {timeout: 300_000});
}

export async function checkCKbIndexSync() {
    let acc1 = generateAccountFromPrivateKey(ACCOUNT_PRIVATE);
    let tip_num = await rpcDevCLient.getTipBlockNumber()
    for (let i = 0; i < 1000; i++) {
        let cap = await getCellsCapacityRequest(
             {
                script: acc1.lockScript,
                scriptType: "lock"
        },CKB_DEV_RPC_INDEX_URL)
        console.log(cap)
        if (BI.from(tip_num).lte(BI.from(cap.blockNumber))) {
            return
        }
        console.log("current sync:", BI.from(cap.blockNumber).toNumber(), " expected:", BI.from(tip_num).toNumber())
        await Sleep(1000)
    }
}
