import fetch from "cross-fetch";
import {CKB_LIGHT_RPC_URL, CKB_RPC_URL, lightClientRPC, rpcCLient} from "../config/config";
import {HexNumber, Script} from "@ckb-lumos/base";
import {ScriptType} from "@ckb-lumos/light-client/src/type";
import {waitScriptsUpdate} from "../service/lightService";
import {BI} from "@ckb-lumos/bi";
const assert = require("node:assert/strict");

type TestLightClientScript = {
    script: Script;
    scriptType: ScriptType;
};
describe('get_transactions', function () {
    this.timeout(30 * 60_000)
    let test_scripts: TestLightClientScript[] = [
        {
            "script": {
                "codeHash": "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
                "hashType": "type",
                "args": "0xef0273afa67242b1b407eced450f78b2c02a2a23"
            },
            "scriptType": "lock",
        }
    ]
    before(async function () {

        let txs = await rpcCLient.getTransactions({
            "script": test_scripts[0].script, "scriptType": test_scripts[0].scriptType,
            "groupByTransaction": true
        }, "asc", "0x1ff")
        console.log(txs.objects[0].blockNumber)
        console.log(txs.objects[txs.objects.length - 1].blockNumber)
        await lightClientRPC.setScripts([
            {
                "script": test_scripts[0].script,
                "scriptType": test_scripts[0].scriptType,
                "blockNumber": BI.from(12112687).sub(1).toHexString()
            }
        ])
        await waitScriptsUpdate(BI.from(12116260),CKB_LIGHT_RPC_URL)
    })

    for (const grouped of [false, true]) {
        it(`groupByTransaction:${grouped}`, async () => {
            // 1. 固定历史脚本、区块区间、分组方式及该用例原有的分页大小。
            // 2. 用各自的游标查询轻客户端和全节点，逐页核对完整的有序结果，直到两端都为空。

            // 1. 固定历史脚本、区块区间、分组方式及该用例原有的分页大小。
            const {script, scriptType} = test_scripts[0];
            const key = {script: {code_hash: script.codeHash, hash_type: script.hashType, args: script.args},
                script_type: scriptType, group_by_transaction: grouped,
                filter: {block_range: [BI.from(12112687).sub(1).toHexString(), BI.from(12116260).toHexString()]}};
            const limit = grouped ? BI.from(1000).toHexString() : "0x1ff";
            let lightCursor: string | undefined, fullCursor: string | undefined;
            const seenLight = new Set<string>(), seenFull = new Set<string>();

            // 2. 用各自的游标查询轻客户端和全节点，逐页核对完整的有序结果，直到两端都为空。
            for (let page = 1; ; page++) {
                const label = `[2] get_transactions grouped=${grouped} page=${page}`;
                const light = await readPage(CKB_LIGHT_RPC_URL, "get_transactions", key, limit, lightCursor, `${label} light`);
                const full = await readPage(CKB_RPC_URL, "get_transactions", key, limit, fullCursor, `${label} full`);
                assert.equal(light.objects.length, full.objects.length, `${label}: page size`);
                if (!full.objects.length) break;
                const fields = (row: any, hash: string) => ({hash, block: row.block_number, index: row.tx_index,
                    ...(grouped ? {cells: row.cells} : {ioIndex: row.io_index})});
                assert.deepEqual(light.objects.map((r: any) => fields(r, r.transaction.hash)),
                    full.objects.map((r: any) => fields(r, r.tx_hash)), `${label}: ordered transactions`);
                for (const [side, cursor, seen] of [["light", light.last_cursor, seenLight], ["full", full.last_cursor, seenFull]] as const) {
                    assert.ok(typeof cursor === "string" && cursor.length > 2, `${label} ${side}: non-empty page must have a cursor`);
                    assert.equal(seen.has(cursor), false, `${label} ${side}: repeated cursor ${cursor}`);
                    seen.add(cursor);
                }
                lightCursor = light.last_cursor;
                fullCursor = full.last_cursor;
            }
        });
    }
});

// Use an abortable HTTP request: a timed-out browser worker must not leave an
// unbounded HTTP request holding Mocha open. Do not retry or shrink a failed page.
async function readPage(url: string, method: "get_transactions", key: any, limit: string, cursor: string | undefined, label: string) {
    const params = cursor === undefined ? [key, "asc", limit] : [key, "asc", limit, cursor];
    console.log(`${label}: limit=${limit} cursor=${cursor || "<first>"}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
        const response = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, signal: controller.signal,
            body: JSON.stringify({id: 1, jsonrpc: "2.0", method, params})});
        if (!response.ok) throw Error(`HTTP ${response.status}`);
        const reply = await response.json();
        if (reply.error) throw Error(JSON.stringify(reply.error));
        console.log(`${label}: rows=${reply.result.objects.length}`);
        return reply.result;
    } catch (err) {
        throw Error(`${label} limit=${limit} cursor=${cursor || "<first>"}: ${err.message}`);
    } finally { clearTimeout(timer); }
}
