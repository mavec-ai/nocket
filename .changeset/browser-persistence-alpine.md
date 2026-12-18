---
"@nocket/web": minor
---

Add browser persistent storage and the bundled Alpine template. Named storages now use engine IndexedDB data disks (`kwdisk:nocket.<name>-v1`) with `localStorage` metadata and exclusive Web Locks, so files survive page reloads and conflicts are reported as `E_STORAGE` instead of silently falling back to memory. `@nocket/alpine` boots the pinned engine image shipped as `dist/alpine.erofs` next to the browser bundle (the static host must support HTTP Range requests), so `Machine.boot({ template: "@nocket/alpine", storage: { name } })` works out of the box in the browser. `supports.storage` is now `true` on `@nocket/web`.
