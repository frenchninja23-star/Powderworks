# Powderworks 🔥

A density-based falling-sand simulation in the spirit of **Sandspiel** and **Powder Game 2**.
Pure HTML/CSS/JS — no build step, no dependencies — so it runs anywhere, including GitHub Pages.

## Play locally

Just open `index.html` in a browser, or serve the folder:

```sh
python3 -m http.server 8000
# then visit http://localhost:8000
```

## Deploy to GitHub Pages

1. Create a repository on GitHub and push this folder:
   ```sh
   git init
   git add .
   git commit -m "Powderworks"
   git branch -M main
   git remote add origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```
2. On GitHub: **Settings → Pages → Source: Deploy from a branch**, pick `main` / `/ (root)`, save.
3. Your game is live at `https://<you>.github.io/<repo>/` within a minute or two.

## How it works

- **Density physics** — every element has a density (kg/m³-ish). Anything sinks through
  anything less dense: sand through water, water through oil, molten metal through lava;
  light gases bubble up through liquids and float over heavier gases.
- **Heat simulation** — every cell has a temperature. Heat moves by *conduction*
  (weighted by each element's conductivity — metal pipes heat, air insulates),
  *radiates* toward ambient, and travels with particles as they move.
- **Phase changes** — melting, freezing, boiling and condensing points per element:
  ice ⇄ water ⇄ steam, sand → molten glass → glass, stone ⇄ lava, metal ⇄ molten metal…
- **Combustion** — ignition temperatures, fuel values, explosives (gunpowder, hydrogen),
  embers, smoke and ash. Hydrogen flames leave steam behind, as chemistry demands.
- **Reactions** — water quenches lava into obsidian, salt dissolves into brine
  (which freezes at −21 °C and rusts metal fast), acid eats through nearly everything,
  plants drink water and grow, seeds sprout, acid fumes kill plants…
- **Four kinds of matter** — powders, liquids, gases, and *structures* (wood, metal,
  ice, plant, wall…) which ignore gravity so you can build with them. Plus rigid
  falling solids (stone) and energy (fire, embers).

## Discovering elements

You start with roughly two-thirds of the element roster. The rest (obsidian, glass,
steam, brine, molten metals…) must be *created* through reactions, then identified
with the **Inspect** tool — click a cell and, if it's something new, it's added to
your palette permanently (saved in your browser). Open **☰ Elements** any time for
the full numbered catalogue, including undiscovered slots.

## Testing vs. World

**Testing** is the small sandbox you land on — fast, disposable, good for trying out
reactions. The **World →** button switches to a much larger map that runs from the
ground up to open sky (the empty space at the top *is* the top of the atmosphere).
Each World preset sets its own ambient temperature, so the whole map slowly drifts
toward it over time — pick **Ice World** and watch its lake freeze over on its own.
Switching back to Testing doesn't lose your World progress, or vice versa — both
stay exactly as you left them.

Presets (via the dropdown that appears in World mode):
- **Earth** — coastline, ocean, trees. Mild ambient.
- **Ice World** — snowfields and an unfrozen lake, ambient far below 0 °C.
- **Volcanic World** — lava pools and a volcano vent, warm ambient.

Loading a preset replaces whatever's currently on the World map.

## Controls

| Input | Action |
|---|---|
| Left-drag | Paint selected element |
| `[` / `]` | Brush size down / up |
| `I` | Inspect tool |
| `E` | Eraser |
| `H` | Temperature view |
| `X` | Element codex |
| `Space` | Pause / resume |
| `C` | Clear the current world |

Tip: try `index.html#demo` for a pre-ignited test scene, or
`index.html#world-ice` / `#world-earth` / `#world-volcanic` to jump straight
into a World preset.
