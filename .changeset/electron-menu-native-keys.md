---
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
---

On macOS, `@e2e-dev/electron` reaches the app's native menu bar through the desktop engine's native driver, which it now installs with it from `@e2e-dev/desktop-darwin-arm64` or `@e2e-dev/desktop-darwin-x64`. `electron.menu.items()` reads every menu item with its label, state, and accelerator, and `electron.menu.click(['File', 'Save'])` runs an item with the menus closed and the app in the background. `electron.keyboard.press(key, { native: true })` sends the key through macOS to the active window, so menu accelerators and `before-input-event` receive it. Both need Accessibility permission for the app that starts e2e. The desktop driver gains the calls that read and press an app's menu bar.
