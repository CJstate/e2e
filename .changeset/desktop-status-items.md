---
'@e2e-dev/desktop': patch
---

`screen` reads an app's status items in the menu bar: each is a `menuitem` under a `menubar`, a tap opens or closes its menu, or does what an item with no menu does (such as showing a popover), and an open menu's items and a popover's controls are read under it. An app with no Dock icon now opens on its status items alone; `app.open()` no longer fails because it lists no window.
