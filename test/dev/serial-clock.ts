// Mechanical timer only: the case owns all RPCs and decides what constitutes progress.
export function startSerialClock(periodMs: number, tick: () => Promise<void>) {
    let stopped = false, failed = false, failure: unknown;
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
        if (stopped || running) return;  // Skip a busy tick; never enqueue extra blocks.
        running = Promise.resolve().then(tick).catch(error => {
            failed = true; failure = error;
            clearInterval(timer);
        }).then(() => { running = undefined; });
    }, periodMs);
    function check() { if (failed) throw failure; }
    return {
        check,
        async stop() {
            stopped = true;
            clearInterval(timer);
            await running;  // No late block can race the next phase or a new fixture.
            check();
        },
    };
}
