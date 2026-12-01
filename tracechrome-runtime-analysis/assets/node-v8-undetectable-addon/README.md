# node-v8-undetectable-addon

Minimal Node/V8 addon for creating a `document.all`-style undetectable object.

This cannot be implemented in pure JavaScript because `typeof`, `Boolean()`,
and loose equality against `null` / `undefined` are controlled by V8 internals.
The addon calls `v8::ObjectTemplate::MarkAsUndetectable()`.

## Build

```powershell
npm install
npm run build
npm test
```

The build script sets `TEMP` / `TMP` to the local `.tmp` directory before
calling `node-gyp`, which avoids Windows linker failures caused by relocated or
full temp directories.

## Usage

```js
const { createHTMLAllCollection } = require("./");

const all = createHTMLAllCollection();

console.log(typeof all); // "undefined"
console.log(Boolean(all)); // false
console.log(all == undefined); // true
console.log(all === undefined); // false
console.log(Object.prototype.toString.call(all)); // "[object HTMLAllCollection]"
```

## Notes

This uses the direct V8 C++ API, not Node-API. It must be rebuilt for the target
Node/V8 version and may need maintenance when V8 changes its public API.
