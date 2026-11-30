import fetch from "cross-fetch";

// The old browser RPC bridge and the public full node are independent endpoints.
// Abort the actual HTTP request, including reading its body; never retry a missing page.
export async function callLegacyRpc(url: string, method: string, params: unknown[], label: string) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
        const response = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, signal: controller.signal,
            body: JSON.stringify({id: 1, jsonrpc: "2.0", method, params})});
        if (!response.ok) throw Error(`HTTP ${response.status}`);
        const reply = await response.json();
        if (reply.error) throw Error(JSON.stringify(reply.error));
        return reply.result;
    } catch (err) {
        throw Error(`${label} ${method}: ${err.message}`);
    } finally { clearTimeout(timer); }
}

export async function readPage(url: string, method: "get_transactions", key: unknown, limit: string, cursor: string | undefined, label: string) {
    const params = cursor === undefined ? [key, "asc", limit] : [key, "asc", limit, cursor];
    const requestLabel = `${label} limit=${limit} cursor=${cursor || "<first>"}`;
    console.log(requestLabel);
    const page = await callLegacyRpc(url, method, params, requestLabel);
    console.log(`${label}: rows=${page.objects.length}`);
    return page;
}
