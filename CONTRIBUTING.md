# Contributing to WebOrca

Thanks for wanting to help! WebOrca runs OrcaSlicer's slicing engine in the browser. The web app is in
[wasm/app](wasm/app), the bridge to the engine in [wasm/engine](wasm/engine), the server in
[wasm/deploy](wasm/deploy), and the slicing code inherited from OrcaSlicer in [src/libslic3r](src/libslic3r).

## Where a change belongs

- **The web app, the server, the WebAssembly build:** here. Open an [issue](https://github.com/nozamdavid/weborca/issues) first when the change is large.
- **Slicing results, printer profiles and translations of the desktop app:** in [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer), when the desktop app has the same problem. WebOrca gets the change with the next update from there.
- **Security problems:** report them privately, as described in [SECURITY.md](SECURITY.md).

## Set up

Changes to the web app need the compiled modules once. [Build and run](wasm/deploy/README.md#build-and-run) has the
one command that builds them and the tools it needs. Then start the app:

```sh
npm ci --prefix wasm/app
npm --prefix wasm/app run dev
```

## Before you open a pull request

- Keep it to one topic, and explain what was wrong and why this fixes it.
- Add a test that fails without your change, in the nearest existing suite of `wasm/tests/node`.
- Run the [source checks](wasm/ci/README.md#run-the-source-checks-locally). GitHub runs the same commands on your pull request.
- For a change in the engine or in how the app looks, also run the [suites that need compiled modules](wasm/ci/README.md#run-the-suites-that-need-compiled-modules).
- Say which browsers and printers you tested, and what you could not test. Add screenshots for visible changes, on desktop and phone width.

## Rules that are easy to miss

- **Old projects and profiles must keep working.** Never change what an existing setting means.
- **Match the desktop app.** When WebOrca and OrcaSlicer show or slice something differently, OrcaSlicer is the reference.
- **Keep changes to inherited C++ small** and list them in [wasm/PATCHES.md](wasm/PATCHES.md), so that updates from OrcaSlicer stay possible.
- **Texts of the web app are translated.** Add new texts to `wasm/app/src/locales/en.json`; `check:locales` compares the other languages with it.
- **Don't reformat existing code** or mix unrelated edits into a change.
- **Never use a real printer or account of someone else in a test.** Use the fixtures in `wasm/tests`.

## Using AI tools

AI tools are welcome. You are responsible for the change: run it, understand it, and describe only tests that really ran.

## License

By contributing you agree that your work is published under the [GNU Affero General Public License v3](LICENSE.txt).
