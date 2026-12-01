# Wartime Letters Archive

A Windows program for transcribing and cataloguing a family collection of First and Second World War letters (1914 to 1946): scans of letters and envelopes, transcriptions (typed or AI-assisted), people, places on a map, a timeline, booklets and exports, with automatic backups.

**This repository holds only the program.** Nobody's letters, scans, names or keys are stored here: those live in each person's own archive folder and backups.

## Installing

Download `Wartime-Letters-Archive-Setup-<version>.exe` from the [latest release](https://github.com/ThePonker/wartime-letters-archive/releases/latest) and run it. The installer isn't signed, so Windows shows "Windows protected your PC": click **More info**, then **Run anyway**. Choose "Only for me".

After that the program **updates itself**: it checks for a new release when it starts, downloads it quietly, and installs it when you close the program.

## For developers

Electron app. `src/` is the window (plain JavaScript, bundled by esbuild); `electron/` is the desktop side: the archive folder and SQLite catalogue (`archive.js`), backups and restore (`backup.js`), OneDrive safeguards and the lock file (`onedrive.js`), updates (`updates.js`) and map search (`geocode.js`). The full design notes are in the handover document kept with the project files.

    npm install            # also patches electron-builder (scripts/patch-builder.cjs)
    npm test               # builds, runs test/unit.mjs, then drives the real app with Playwright (xvfb on Linux)
    npm run dist           # builds release/Wartime-Letters-Archive-Setup-<version>.exe without publishing

**Releasing:** bump `version` in `package.json` and `APP_VERSION` in `src/app.js`, update `docs/User-Guide.pdf`, then push to `main`. The GitHub Actions workflow runs the checks on Windows, builds the installer on Windows and publishes a release for any version not yet released. Installed copies pick it up automatically.
