# scratchpad
Example of the UI extension API (docs/UI_CONTRACT.md): a side-pane panel opened from a composer button.
Notes typed in the panel (kept per chat in the browser) can be attached to the next message; the
message records where the text came from in `meta` (never shown to the model).

## Interfaces
| kind | name | details |
|---|---|---|
| contributes | `ui.panel` | `{id: 'scratchpad', title: 'Scratchpad', icon: '📝', module: 'panel.js'}` |
| | `ui.toolbar` | `{id: 'scratchpad', title: 'Open the scratchpad', icon: '📝', panel: 'scratchpad'}` |
| | `assets:ui` | serves `ui/*` at `/api/assets/scratchpad/` |
| tools / services / routes / events / policies / context / lifecycle | – | |
| files | – | |

## Example
```
"plugins": {"enabled": [..., "scratchpad"]}   ->  📝 above the message box opens the panel
```
