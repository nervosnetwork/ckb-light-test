const assert = require("node:assert/strict");
import * as fs from "fs";
import {BI} from "@ckb-lumos/bi";
import {CKB_LIGHT_RPC_URL, CKB_RPC_INDEX_URL, CkbClientNode} from "../../config/config";
import {callLegacyRpc, readPage} from "../../service/legacyRpc";
import {Sleep} from "../../service/util";
import {getTestDataByFile} from "./test_data";

describe("demo", function () {
    this.timeout(90 * 60_000);
    before(async () => {
        await CkbClientNode.clean();
        await CkbClientNode.start();
        const tip = await callLegacyRpc(CKB_LIGHT_RPC_URL, "get_tip_header", [], "light startup");
        assert.match(tip.hash, /^0x[0-9a-f]{64}$/, "轻客户端就绪后应返回实际链尖哈希");
    });

    const files = fs.readdirSync("resource").filter(file => file.endsWith(".json")).sort();
    for (const file of files) {
        describe(`resource/${file}`, () => {
            it("getTransactions", async () => {
                // 1. 登记历史数据文件中的脚本，等待每一条都扫描到本文件的结束高度。
                // 2. 在同一区块范围内分别分页查询全节点和轻客户端，验证数据文件中的交易都已索引。

                // 1. 登记历史数据文件中的脚本，等待每一条都扫描到本文件的结束高度。
                const data = getTestDataByFile(`resource/${file}`);
                const watched = data.getScriptSet();
                const blockRange = [BI.from(data.begin_block_num).toHexString(), BI.from(data.end_block_num).toHexString()];
                const scripts = watched.map(row => ({script: row.script, script_type: row.script_type,
                    block_number: BI.from(Math.max(0, row.block_num - 1)).toHexString()}));
                await callLegacyRpc(CKB_LIGHT_RPC_URL, "set_scripts", [scripts], `${file} light`);
                const deadline = Date.now() + 30 * 60_000;
                const keyOf = (row: any) => JSON.stringify([row.script_type, row.script.code_hash, row.script.hash_type, row.script.args]);
                const keys = scripts.map(keyOf);
                assert.ok(keys.length > 0, `[1] ${file}：历史文件应至少给出一条脚本`);
                for (;;) {
                    const indexed = await callLegacyRpc(CKB_LIGHT_RPC_URL, "get_scripts", [], `${file} light sync`);
                    const heights = new Map<string, number>(indexed.map(row => [keyOf(row), BI.from(row.block_number).toNumber()]));
                    const lowest = Math.min(...keys.map(key => heights.has(key) ? heights.get(key) : -1));
                    if (lowest >= data.end_block_num) break;
                    if (Date.now() >= deadline) throw Error(`[1] ${file}: 已登记 ${heights.size}/${keys.length}，最低脚本高度 ${lowest}，目标 ${data.end_block_num}`);
                    await Sleep(3000);
                }

                // 2. 在同一区块范围内分别分页查询全节点和轻客户端，验证数据文件中的交易都已索引。
                const found = {full: new Set<string>(), light: new Set<string>()};
                for (let index = 0; index < watched.length; index++) {
                    const row = watched[index];
                    const key = {script: row.script, script_type: row.script_type, group_by_transaction: true, filter: {block_range: blockRange}};
                    for (const [side, url] of [["full", CKB_RPC_INDEX_URL], ["light", CKB_LIGHT_RPC_URL]] as const) {
                        const seen = new Set<string>();
                        let cursor: string | undefined;
                        for (let pageNo = 1; ; pageNo++) {
                            const label = `[2] ${file} script=${index + 1}/${watched.length} ${side} page=${pageNo}`;
                            const page = await readPage(url, "get_transactions", key, "0x3e8", cursor, label);
                            if (!page.objects.length) break;
                            for (const item of page.objects) found[side].add(side === "full" ? item.tx_hash : item.transaction.hash);
                            cursor = page.last_cursor;
                            assert.ok(typeof cursor === "string" && cursor.length > 2 && !seen.has(cursor), `${label}: 非空页的游标应前进，实际 ${cursor}`);
                            seen.add(cursor);
                        }
                    }
                }
                const expected = Array.from(data.getTxHashList());
                const missing = expected.filter(hash => !found.light.has(String(hash)));
                const missingOnFull = missing.filter(hash => !found.full.has(String(hash)));
                assert.deepEqual(missing, [], `[2] ${file} 轻客户端：应包含历史数据文件中的每一笔交易；其中全节点也未找到 ${JSON.stringify(missingOnFull)}`);
            });
        });
    }
});
