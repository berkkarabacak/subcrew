/**
 * The app's environment for an agent program, without the app's own settings (RUNNER_*): an agent that runs this app's
 * tests, or a second copy of the app, must never end up in the live data folder.
 */
export const withoutAppSettings = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^RUNNER_/i.test(name)));
