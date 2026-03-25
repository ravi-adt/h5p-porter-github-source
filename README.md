# H5P Porter

H5P Porter is a static React app for importing, validating, previewing, and exporting H5P content as HTML and SCORM packages.

Developed by Ravindra Sah.

## How It Works

This branch is designed for static hosting. There is no Express backend and no server-side project storage.

- Imported H5P packages are cached in the browser with IndexedDB for the current tab session only.
- Preview uses a service worker to serve imported project files back to the H5P player.
- Exports are generated directly in the browser and downloaded as ZIP files.

Because of that, uploaded projects do not build up a long-term history across visits. Each new tab session starts with a clean workspace.

## Local Development

1. Install dependencies:
   `npm install`
2. Start the static dev server:
   `npm run dev`

Before Vite starts, the runtime assets are copied into `public/` so the app can use the shared H5P libraries and standalone player without a backend.

## Build for Static Hosting

1. Build the static site:
   `npm run build`
2. Upload the contents of `dist/` to your VPS web root or any static host.

The generated build already includes:

- the app UI
- the H5P standalone player under `h5p-player/`
- the shared H5P libraries under `libraries/`
- the browser service worker
- the generated shared runtime manifest

## Deployment Archive

Create a static hosting archive with:

`npm run package:deploy`

The archive is written to `releases/h5p-porter-static.zip`.

## Local Preview of the Built App

If you want to preview the built static site locally:

`npm start`

This only serves the built `dist/` folder locally. It is not required on the VPS.

## Netlify Source Deploys

This repo now includes `netlify.toml` so Netlify can build from source instead of serving the raw Vite files.

- Build command: `npm run build`
- Publish directory: `dist`
- Node version: `22`

If you want a GitHub/source archive for Netlify or GitHub, create it with:

`npm run package:github-source`

That archive is written to `releases/h5p-porter-github-source.zip`.

For drag-and-drop static uploads, keep using `releases/h5p-porter-static.zip` instead.

## Environment Variables

- `DISABLE_HMR`: Set to `true` to disable Vite hot reload in remote editing sessions.

## Shared H5P Libraries

If you add or update folders inside `libraries/`, run `npm run dev`, `npm run build`, or `npm run package:deploy` again so the static runtime bundle is regenerated.
