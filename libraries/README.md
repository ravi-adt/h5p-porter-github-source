Drop shared H5P library folders here.

Each library should live in its own folder and include a `library.json` file.
A folder name by itself is not enough. The folder must contain the real library files
from H5P, including `library.json` and the library's JS/CSS assets.

Examples:
- `libraries/H5P.MultiChoice-1.16/library.json`
- `libraries/H5P.Question-1.5/library.json`
- `libraries/H5P.JoubelUI-1.3/library.json`
- `libraries/FontAwesome-4.5/library.json`

The app will use these shared libraries for preview and export when an imported `.h5p`
does not bundle the required library folders itself.

To install the shared set used by the current demo content, run:
- `npm run install:h5p-libraries`
