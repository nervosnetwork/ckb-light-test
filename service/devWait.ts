import {BI} from "@ckb-lumos/bi";
import {lightClientRPC} from "../config/config";
import {Sleep} from "./util";

// Local dev RPCs use a stationary chain. A Mocha timeout must not leave an old
// polling loop running against the next suite's fresh nodes on the same ports.
export async function waitForDev<T>(label: string, read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 300_000;
    let last: T;
    do {
        const remaining = Math.max(1, deadline - Date.now());
        let timer: ReturnType<typeof setTimeout>;
        try {
            last = await Promise.race([read(), new Promise<T>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label}: RPC read timed out`)), Math.min(10_000, remaining));
            })]);
        } finally { clearTimeout(timer); }
        if (ready(last)) return last;
        await Sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
    } while (Date.now() < deadline);
    throw new Error(`${label}: deadline exceeded; last=${JSON.stringify(last)}`);
}

export async function waitDevScripts(target: BI) {
    await waitForDev(`dev scripts must reach ${target.toNumber()}`,
        async () => (await lightClientRPC.getScripts()).map(row => row.blockNumber),
        heights => heights.length > 0 && heights.every(height => target.lte(BI.from(height))));
}
