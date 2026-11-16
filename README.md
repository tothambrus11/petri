# Web: p5.js sketch, global mode (TypeScript) project

Written in Yukibana Light. The files are where they were in the browser; `.devcontainer/Dockerfile`, `.devcontainer/devcontainer.json`, `.editorconfig`, `.gitattributes`, `.github/dependabot.yml`, `.github/workflows/ci.yml`, `.gitignore`, `.prettierrc.json`, `.vscode/extensions.json`, `package.json` and `vite.config.js` were generated when it was downloaded, for the tools below, and can be changed like any other file.

## Run

With Node.js 20.19 or later:

```sh
npm install
npm run dev                 # a local server that reloads as you edit
npm run build               # the site, in dist/
npm run typecheck           # tsc: Vite does not check types
```

## Editors

VS Code and WebStorm open the folder as it is.

## Checks

Beside the tests, the project is checked with these, from the project folder with the project's tools installed, as CI runs them:

- **Format**: `npm run format:check`; `npm run format` fixes what it reports

## Continuous integration

`.github/workflows/ci.yml` runs **Build** and **Format** on GitHub Actions for every pull request and every push to `main`, each in the image it names (`node:24`). A check fails on what it would change or report; the commands under "Checks" fix it.

`.github/dependabot.yml` has Dependabot open a pull request each week for newer dependencies, actions and images.

## Dev container

`.devcontainer/` describes a container with the tools to build, test and check this project, the ones CI uses. VS Code (with the Dev Containers extension) offers to reopen the folder in it; GitHub Codespaces and the `devcontainer` CLI use it too.

## Line endings

`.gitattributes` stores every text file with LF line endings and checks it out with LF on every system, whatever `core.autocrlf` is set to, so a clone on Windows needs no setting and builds the same in a container or in CI.

## Licence

The project has no licence yet, which means nobody else may use, copy or change it. To let them, add a `LICENSE` file (choosealicense.com compares the usual ones) and name it in the build file.

