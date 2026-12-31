# Beaver — Laser and CNC Router software for the AtomStack C4 Pro

A desktop app for Windows and Mac for the **AtomStack C4 Pro**, in two workspaces. Switch between them with the **Laser engraver / CNC router** switch at the top right.

* **CNC router**: a simple, guided workspace for the C4 Pro's 200 W spindle. It turns any picture or drawing into `.nc` G‑code, shows the cut path in 3D on the X, Y and Z axes, and controls the machine (homing, zeroing, jogging, touch‑plate probing, carving). It is described in the next section.
* **Laser**: designs and runs laser jobs with the laser module. It also works with other GRBL‑family and Marlin machines.

## Download

**[Download the Windows installer (Beaver-Setup-0.4.2.exe)](https://github.com/RGriese/beaver1/raw/main/downloads/Beaver-Setup-0.4.2.exe)**, or open the [downloads folder](https://github.com/RGriese/beaver1/tree/main/downloads) or the [Releases page](https://github.com/RGriese/beaver1/releases/latest) and pick the file for your computer:

| Computer | File |
|---|---|
| Windows 10 / 11 | **Beaver-Setup-0.4.2.exe**: the installer, double‑click it |
| Mac (macOS 12 or newer, Intel or Apple Silicon) | **Beaver-0.4.2-mac.dmg**: open it and drag Beaver onto Applications |
| Windows, without installing | **Beaver-0.4.2-portable.exe**: runs from anywhere, e.g. a USB stick |

Prefer not to install anything? **[Open Beaver in your browser](https://rgriese.github.io/beaver1/app/)** (Chrome or Edge; see [Web version](#web-version-open-in-a-browser-share-by-email)). That link can be shared by email. There is also a download page at <https://rgriese.github.io/beaver1/>. The first time you open Beaver, Windows or macOS shows a warning because the app isn't signed with a paid certificate: see [Download and install](#download-and-install) for the one‑time steps.

## CNC router mode

The left panel walks through the steps from top to bottom:

1. **Material**: pick it from the drop‑down. The common materials come first: **wood, aluminium, ceramic tile, acrylic and mild steel**, followed by more woods, plastics and metals. Enter the material size: **width (X), length (Y) and depth (thickness)**. These are limited to the **400 × 400 mm work area**, and a small map shows the material and design on it.
2. **Bit and speeds**: choose the bit and its number of flutes. Every bit's **Bit width** can be changed to match your own bit (measure across the cutting part; for a V‑bit, across the top of the V), and V‑bits also have **V angle** and **Tip width**. Beaver remembers your measurements for each bit in the list. The 60° V‑bit starts at 1.7 mm wide; a V‑bit can only cut as deep as its point is long (1.47 mm for that one), and Beaver warns if the depth is deeper. Beaver suggests **starting feeds and speeds that will not ruin the bit**:
   * The feed is worked out as rpm × flutes × chip load.
   * The chip load is kept inside the safe range for that material and bit size. Too low makes the bit rub, overheat and go dull; too high can snap it.
   * The depth per pass is kept conservative for a light 200 W machine.
   * If you type your own values, each one is checked and you get a ✓, ⚠ or ⛔ with advice.
   * Tile needs a diamond engraving bit, and mild steel a carbide V‑bit. Beaver switches to the right bit, limits tile and steel to shallow engraving, and blocks unsafe combinations.
3. **Picture**: open any JPG, PNG, BMP, GIF, WebP, SVG or DXF. You can also drag it onto the window or paste it. Or click **Text** to type words straight into the project, with no picture needed: choose any font installed on the computer (or **Load font file…**, several at once; in the web version, **Use this computer's fonts…** first), the height of the capital letters, bold, italic, centred or left/right lines, letter and line spacing, and the **Carving depth** (the deepest point of the letters). It is the same Carving depth as everywhere else in Beaver, so a change in the Text window or under the 3D buttons is one change, and the Text window says how deep the letters will be with the bit that will be used. The letters become shapes, overlapping letters of script fonts are joined, and the text is carved with **3D cut, Hand carved** and the 60° V-bit, like carved lettering. Single-line fonts are engraved along their lines (Outline trace). Click **Text** again to change the words or the font. Beaver reads TrueType and OpenType fonts (.ttf, .otf), font collections (.ttc, .otc: every face in them is listed) and older PostScript Type 1 fonts (.pfb, .pfa, listed by the name in their .pfm file). The Windows app finds the fonts in the Windows Fonts folder, your own installed fonts, and fonts Windows has registered from other folders; **Add a font folder…** adds a font library kept anywhere else (Beaver remembers it; the web version uses it for that visit). Under the text box Beaver says which typed letters the chosen font does not have: they are left out (no empty box is carved), and for fonts with capitals only the capitals stand in for small letters. Decorative fonts whose letters are drawn from overlapping pieces (Waltograph, for example) carve whole, the way the font shows them. An SVG whose words are still text (not turned into outlines) is explained instead of opening empty. **Rotate left / Rotate right** turn it 90° to suit the material, and **Fit to material** makes it as big as the material allows (5 mm margin), centred. If turning it would make it noticeably bigger, Beaver says so. **Read as** (under Picture) decides what counts as dark. **Shades of grey** suits photos. **Black lines only** suits cartoons and logos: bright colours such as magenta or yellow count as light, so only the black linework is carved, rather than the whole coloured shape. Beaver picks this by itself when a picture is mostly black ink and flat bright colours. For those pictures, **V-carve** gives the sharpest result; a flat or ball bit wider than the lines cannot get into them.

   **Detailed drawings (SVG)**: an SVG made like a picture, such as a shaded illustration built from hundreds of filled pieces in many shades (often exported from Illustrator), or one with gradients or pictures inside, is read **as a picture**. Beaver draws it sharp at 3600 px on its long side (300 dpi or finer up to about 300 mm) and carves every line and shade, as with a PNG. A drawing sized in screen pixels (as most are) opens filling 80 % of the material; one sized in mm, cm or inches opens at that size. Changing **Read the drawing as** keeps the size you set. A plain drawing (a few shapes and lines) is still read by its shapes, exactly, with each colour as a layer. **Read the drawing as** (under Picture) switches between *A picture: every line and shade* and *Shapes and outlines*.
   * **Detail**: every carving type works from the picture at 300 dpi (0.085 mm) or finer. Under the picture, Beaver shows how many dpi the picture itself has at the chosen size. If it has fewer, its edges are smoothed out, and Beaver says how many pixels a picture needs for full detail at that size. **Sharpen** (under Adjust) gives fine edges more contrast, so small details stand out. Beyond the picture, the bit sets the limit: nothing narrower than the bit can be carved, so a 3.175 mm bit loses lines a 1.7 mm V‑bit keeps.
4. **What to carve**: three big buttons cover most projects:
   * **3D cut**: the picture carved in 3D.
   * **Outline trace**: the bit follows the outlines of the shapes, like drawing with it.
   * **High resolution carve**: 3D carving with every finishing line 0.085 mm apart (300 dpi), for the most detail. It takes longer.

   3D cut and High resolution carve have four **styles**. **Normal**: the picture is carved into the wood, darkest parts deepest. **Hand carved**: like hand-carved lettering. Each letter or dark shape is cut into the wood with two sloping walls that meet in a sharp crease down the middle of every stroke; wider strokes go deeper and corners get crisp facets. One wall angle is used for the whole design, set so the widest stroke reaches the **Depth**, but never steeper than the V-bit's own V, and never deeper than the V is long (1.47 mm for the 1.7 mm 60° engraving bit; above the V a bit does not cut, it only rubs). A wider V-bit (such as 6 mm) can carve deeper. The note under **Size and depth** says how far apart the walls came out and how deep the crease is. Choosing a style never changes the depth. Made for text and fonts (see **Text** under Picture); it works on drawings and black-on-white pictures of letters or logos too. Settings saved with the older Emboss style open as Normal. **Raised**: the picture stands up with a flat top at the surface, and the background is cleared flat to the depth; **Dark / light split** (Picture adjustments) sets where the edge is. **Shaded**: for pictures with colour gradients, the shading of each colour becomes a 3D shape. Darker shading stands up and lighter shading is carved down: a colour that is lighter in the middle dips down there (a bowl), and one that is lighter at the sides rises to its darker middle (a dome). Beaver finds each area of one colour, following its gradient, and stretches that area's shading over the full depth, so even a soft gradient becomes a clear shape; flat colours stand by how dark they are (black lines highest) and the light or see-through background is carved down to the depth. When you open a picture with colour gradients, Beaver chooses 3D cut with the Shaded style by itself and says so; pick another button or style to carve it differently.

   **Carving depth** sits right under the bit: type it, or step it with **−** and **+**. The depth is yours: Beaver never puts its own number in. It stays the same when you switch buttons, styles, bits, pictures or materials, when you make new text, and the next time you open Beaver, and the carving never goes deeper than it. It is the same number as **Carving depth** under Size and depth and in the Text window. If the bit or material cannot go that deep (a V-bit cuts no deeper than its V: 1.47 mm for the 1.7 mm 60° engraving bit; tile and steel only take shallow engraving), your number stays as you set it, the carving stops shallower, and a note in orange says why and what to change. Cut-outs keep their own depth: just through the material, unless you set it yourself.

   Each button has its own **End bit for this project** list, with the recommended bit first and a line on what each kind of bit does. 3D cut suggests a 1/16" ball nose (the 60° V‑bit for cartoons, a 1/8" flat end mill for Raised), High resolution carve the 60° V‑bit, Outline trace the 60° V‑bit. With a bit wider than 2 mm, Beaver says so and what would carve finer. A bit you choose stays chosen when you switch buttons, if it suits the new one.

   **More carving types** has the others:
   * **Photo engraving**, the best choice for photos and portraits. A 30° V‑bit engraves parallel lines 0.3–0.7 mm apart, and each groove is as wide as the picture is dark at that spot, so the grooved share of the surface matches the darkness, like the dots of a printed photo. One shallow pass (about 0.65 mm deep at most with 0.45 mm lines). On **bare wood** the grooves read as dark; for the most contrast, paint or stain the board dark first and choose **Painted dark first**, so the grooves show light wood.
   * **V-carve**, the sharpest choice for cartoons, logos, letters and line drawings. The V‑bit runs along the middle of each dark line or shape and goes deeper where it is wider, so each groove is exactly as wide as the line in the picture, with crisp edges and sharp corners. With the 60° V‑bit (1.7 mm across the top) a 1 mm line becomes a groove 0.87 mm deep, and a 0.4 mm hairline one 0.35 mm deep. Shapes wider than the bit reaches get straight walls at the full depth and a flat floor, cleared in fine passes. **Detail** sets how finely Beaver works it out (300, 500 or 850 dpi).
   * Carve out (pocket)
   * **Colour layers**: each colour of the picture or drawing is a layer, and you set how deep each one is cut (0 leaves it uncut). Beaver finds the main colours by itself (or choose how many under **Colours**), folds shading and blurred edges into the nearest colour, and keeps a see‑through background as its own layer. It starts lighter colours shallow and darker ones deeper. The layers are cut shallowest first: the first depth is cleared everywhere a colour goes at least that deep, then the deeper colours are taken further, each in safe passes. Parts narrower than the bit stay uncut, and Beaver says how much.
   **How Beaver reads a picture (like a laser engraver):** Beaver reads files the way laser engraving software does.
   * **Pictures and filled shapes are scanned in lines.** Every carving that removes an area (3D cut, High resolution carve, V-carve, Carve out, Colour layers and Photo engraving) is cut in straight lines along X across the whole picture, all shapes at once. It starts at the bottom left (the front of the material) and works towards the back, going back and forth, with the bit going up and down with the highs and lows of the picture. On every pass the bit follows the whole picture, never deeper than that pass allows, and the last pass follows it exactly. Over short white stretches the bit rides 1 mm clear of the wood (**Clearance over uncut wood** in Router settings, Z axis), so it does not mark a board that is not perfectly flat; over longer ones it lifts to the height between cuts (5 mm). Carve out and Colour layers end by going around the edge of each shape, so the walls are crisp (*Fill + edge*): the bit steps down around the edge one pass at a time, like the lines (before 0.4.2 it went round once at the full depth and dug in). Between lines the bit never goes lower than where it left off, so it never drops into wood no pass has cut. The **Line interval** under the preview shows how far apart the lines are, and how many lines per inch that is. With a V-bit, 3D cut and High resolution carve put the lines close enough (at most 0.085 mm apart on most V-bits) that the ridges of wood between them stay under 0.05 mm; wider lines left ridges and jagged edges. Under the carve buttons, **Finish** can be *Lines along X* or *Cross-hatch*: the bit goes over the carving again along Y, which smooths the ridges between lines and the edges they leave, for the cleanest result (about 1.8 times as long). For a cartoon or logo, 3D cut picks the 60° V-bit when the picture is opened: a ball nose is too round for fine black lines and leaves lumpy walls.
   * **Lines are cut like a laser cut planner.** Outline trace follows the outlines: inner shapes first (a hole is cut before the shape around it, so the part stays put), then the nearest next shape, starting at its nearest point.
   * **Each colour of a drawing is a layer.** When an SVG or DXF has more than one colour, each colour becomes a layer (the line colour counts before the fill colour). Choose **Colour layers** and give each colour a depth (0 = not cut) and a cut: *Fill* carves the area of its shapes, *Fill + edge* adds a pass around the edge, and *Line* follows its lines at that depth. The fills are carved first, all together in lines, then the lines, one colour after another.

   Under **Advanced settings**:
   * **Scanning**: *Back and forth* (the default, about twice as fast), or *One direction, left to right*, where every line is cut left to right and the bit lifts and goes back between lines.
   * **Start at**: the bottom (front), as a laser engraver does, or the top (back).
   * **Scan angle**: 0° (lines along X), 90° (lines along Y), or *Cross-hatch* (along X, then along Y, smoothest 3D).
   * **Cut order** (outlines and cut-outs): *Inner first, shortest travel*, or *Left to right*.
   * **Reading**: *In lines, like a laser engraver*, or *Follow the shapes*, the older way: V-carve, Carve out and Colour layers follow the outlines instead, which is often quicker for line art.
   * **Detail (bit overlap)** sets how far apart the lines are for 3D cut and V-carve.
5. **Size and depth**: set the design size and position, and the carving depth. Under **Passes**, Automatic splits the depth into equal passes no deeper than the safe depth per pass. "Choose the number of passes" sets an exact count, for example 6 passes of 0.5 mm instead of plunging 3 mm at once. 3D carving does stepped roughing passes, then one finishing pass.
6. **Cut out (layer 2)**: like adding a cutting layer under the artwork in a laser program. Tick *Layer 2: cut the piece out* and Beaver cuts the piece out of the material after the artwork, along a perimeter: a *Rectangle*, *Rounded rectangle*, *Circle / oval*, *Around the artwork* (its own outline), or **Your own shape**. Set the **margin** around the design, whether it cuts **right through** (0.3 mm into a spare board underneath) or to a set depth, the **holding tabs**, and the **bit**. The cut is outside the line, so the piece keeps its full size, and it is cut in safe passes. The material map shows the cut line, dashed.
   * **Your own shape (PNG, SVG…)**: click *Choose the shape file…* and open a PNG or SVG with any shape: a heart, a star, a shield, a sign outline (JPG, BMP, GIF, WebP and DXF work too). Beaver traces its outline. In a picture the shape is the solid part of a PNG with a see-through background, or the dark part on a light background (a light shape on a dark background works too); in a drawing it is the closed outlines, and lines that join up count. Specks are ignored. **Size**: *Big enough to hold the design* (the default) makes it as small as it can be, keeping its proportions, with the whole design and the margin inside it, placed at the best spot in the shape; *Stretched to the design plus the margin*; or *Set its width* (the height keeps its proportions). **Move the shape right / up** shifts it over the design. Only the outside edge is cut, unless you tick *Also cut out the holes in the shape* (like the middle of an O). The shape is remembered with your settings, and the layer list shows it.
   * **Same bit as the artwork**: the cut-out runs straight after the artwork, in the same program.
   * **Another bit** (for example a V-bit for the artwork and a 1/8" flat end mill for the cut-out): Beaver makes two programs. **Carve layer 1** carves the artwork; then Beaver stops and tells you to lift Z, put in the other bit and set Z zero again (Probe Z, or jog down and Zero Z), leaving X and Y as they are. Then **Carve layer 2** cuts the piece out. The box above the Carve button chooses which layer runs, so either can be run again. **Save .nc** saves one file per layer. The 3D preview carves each layer with its own bit.
   * **Layers** (above the Carve button): the layers are stacked like a laser program's layer list, the artwork (1) on top and the cut-out (2) under it, each with its picture or shape, bit, depth and time. Untick a layer to leave it out, for example to run only the cut-out. With two bits, click a layer to choose which one Carve runs next. The ⚙ button on a layer jumps to its settings.
   * **Copies**: after a carve the head goes back to where it started, and **Back to start** next to the Carve button sends it there again at any time (lifted clear first). Put in the next piece of material and click Carve to make another copy; Beaver counts the copies carved. With two bits, put the first bit back in and set Z zero before each new copy.
   * Beaver warns when the cut-out line would run through the carving, or past the edge of the material, and when the cut-out bit is a V-bit (which cannot cut straight through).

The **centre** shows a 3D preview:

* It simulates the carved material in fine detail (up to 2.5 million points: 300 dpi on a piece up to about 150 × 140 mm), with the toolpath coloured by depth and rapids in red. Zoom in to check small details.
* **Carvings made of thousands of close lines** (High resolution carve, 3D cut and other detailed pictures): drawn over the wood, the lines would hide the carving, so for those Beaver unticks **Toolpath** above the preview. The lines show while the 3D preview is being built (usually a second or two; *Building the 3D preview… %* shows in the corner if it takes longer), then make way for the carved wood. As it plays, a short trail behind the bit shows where it just cut. Tick **Toolpath** to see every line again; your choice stays until you open a carving of the other kind. Unticking **Material** brings the toolpath back, so the preview is never empty. On a computer without graphics acceleration the preview uses a lighter material grid, so it stays quick.
* Buttons switch between **3D, Top (X/Y), Front (X/Z) and Side (Y/Z)** views, with Z exaggeration for shallow carvings.
* Play/scrub animates the bit. A live view follows the real machine during a job.
* **Save .nc** writes the G‑code, and **Open .nc** shows or runs any G‑code file.

The **right panel** controls the machine:

* Connect (USB, or the built‑in simulator), with a DRO showing work and machine coordinates.
* **Home** (`$H`), **Unlock** (`$X`) and **Reset**.
* **Zero X / Y / Z / XY / XYZ** (`G10 L20 P1`), **Go to zero** at safe height, **Lift Z**.
* **When a carve finishes**, the bit goes straight up 10 mm above the material, the spindle stops, and the head goes back to where it was when you clicked Carve, so you can click **Carve** again to run the same artwork. **Back to start** does the same move by hand. The lift height is **Lift when finished** in Router settings (Z axis), and going back can be switched off there.
* **Probe Z** with a touch plate (`G38.2`). A **touch test** comes first: hold the plate against the bit and the bar must light up, so the bit never goes down unless the controller can sense the plate. Enter your plate's measured thickness in the same window. If probing fails, Beaver says why: plate not sensed (check the PROBE socket and clip), probe signal already on (clip touching, or `$6` set the wrong way), or firmware without probing.
* **Check Z** uses the touch plate to check that Z zero is still on the top of the material, without changing it. Use it after a carve, on a part that was not cut. If the machine has lost its Z position (the bit slipping in the collet, or the Z motor losing steps), Beaver says by how much the carving would come out too deep or too shallow, what usually causes it, and can set Z zero again.
* **Exact depth:** Beaver's programs never cut deeper than the depth you set, and they are gentle on the Z axis, because a light Z axis driven hard loses steps, and every step lost on the way up leaves the bit lower for the rest of the job. Z never goes down faster than the plunge speed, lifts and lowers run at a set speed (300 mm/min) instead of full speed, and between cuts the bit lifts 5 mm above the material (1 mm over short uncut stretches while carving). All of these can be changed in Router settings under **Z axis**, and **Lift between cuts** is used exactly as set (before 0.4.2 it was held down to the 5 mm safe height, so raising it made no difference).
* **Motors holding (`$1=255`):** out of the box, GRBL switches the motors off 25 ms after the machine stops (`$1=25`): at every pause, and many times during a detailed carving whenever the stream of tiny moves runs dry for a moment. Each time the Z motor lets go, the weight of the spindle can let the head slip a little lower without the machine knowing, so the rest of the carving goes deeper and leaves a step part way through. When you connect, Beaver checks `$1` and offers to set `$1=255`, which keeps the motors holding all the time (also under **Z axis** in Router settings). Beaver also sends each line to the machine without spaces, so about a fifth more moves fit in GRBL's buffer and it is not left waiting, and after a carve it says if the machine stopped to wait for moves. If the head still ends up lower after that, check that the bit is tight in the collet and that the screws on the Z motor's coupling are tight, and use **Check Z** after a carve. Settings saved by an older version that still had the old heights (2.5 mm between cuts, 6 mm when finished) move up to the new ones; heights you changed yourself stay as they were.
* Jogging, spindle on/off, feed and spindle overrides.
* **Carve** starts the job straight away. It only checks what the machine itself needs: that it is connected and not locked (alarm). Set X/Y zero and Z zero first. Pause and Stop are always available; Stop holds the motion first, so the work zero is kept. If the controller refuses a line of G‑code, Beaver stops and shows that line and the controller's exact reply (for example `error:20`), with what usually fixes it. Two lines that only restate the controller's defaults (`G17`, `G94`) are skipped instead. If the controller refuses the spindle command (`M3 S…`), nothing has been cut yet: Beaver offers to try plain `M3` (no speed), or to leave the spindle to its own switch, and starts the carve again. The choice is kept in **Router settings → Spindle on/off**. **Machine → Spindle test…** (also in the Spindle panel) tries `M3 S…`, then `S…` followed by `M3`, then plain `M3`, asks after each whether the spindle turns, and keeps the one that works; if none does, it offers the hand switch and a summary to copy. When it connects, Beaver uses the controller's own top spindle value (`$30`) for speeds, and warns if laser mode is on (`$32=1`), which lets a spindle turn only during cutting moves. When you switch the spindle yourself, Beaver leaves `M3`/`M5` out of the G‑code and reminds you to switch it on when you click Carve. **Machine → Step‑by‑step setup guide…** walks through connecting, zeroing and starting if you want it. `.nc`, `.tap` and `.ngc` files open in Beaver from Windows (double‑click, or right‑click → Open with → Beaver); if another program already owns `.nc`, Beaver is added to the Open with list instead of taking over.

The router G‑code is deliberately plain and old‑style for the C4 Pro's GRBL controller:

* `G21 G90 G17 G94` header.
* Only `G0` and `G1` moves: no arcs, canned cycles or tool changes.
* `M3 S…` with a spin‑up dwell, and `M5` at the end.
* Rapids only at safe height. Every descent is a `G1` plunge.
* ASCII‑only comments, `.nc` extension.

X0 Y0 is the front‑left corner of the material and Z0 is its top.

Homing only works if your controller has limit switches and `$22=1`. If it doesn't, Beaver explains this and you set zero by jogging instead.

Beaver covers the everyday LightBurn workflow: draw or import artwork, assign colour layers with speed, power and mode, preview the job with a time estimate, frame it, then stream it to the machine. Its G‑code generator also has a **legacy GRBL mode** that is safe for controllers in CNC‑spindle mode, such as the C4 Pro's.

---

## Why the "Legacy GRBL" G‑code style matters on the C4 Pro

The C4 Pro is mainly a CNC router. Its controller drives a spindle, and the laser module plugs into the same PWM output. Router‑oriented GRBL builds usually run with **laser mode off (`$32=0`)**, or they are GRBL 0.9, which has no laser mode at all. In that state:

* `M4` dynamic power isn't supported the way laser software expects.
* Turning on the "spindle" with `M3 S…` keeps it on through `G0` rapid moves. Normal laser G‑code would leave **burn lines across your work between shapes**.

Beaver's default **Legacy GRBL** dialect avoids this:

```gcode
M5                     ; laser off before every rapid
G0 X10.361 Y63.949
G1 X12.861 Y63.949 F600
M3 S800                ; laser on only for the burn
X25.883 Y63.949
X28.383 Y63.949 S0     ; zero-power moves use an explicit S0
```

The included GRBL simulator checks this. It runs the same job in spindle mode and counts how often the laser is lit during a rapid:

* Legacy output: zero.
* Standard `M4` laser output: many.

If your controller is configured with `$32=1` (laser mode), pick **GRBL M4 (dynamic)** in *Device settings* for smoother, faster engraving. To find out which mode your controller uses, open *Device settings* → **Detect from machine**. It reads `$I`/`$$` and suggests the right style, the S‑max (`$30`) and the bed size (`$130`/`$131`).

---

## Download and install

### Windows 10 and 11

* **`Beaver-Setup-0.4.2.exe`** is the installer, and the recommended download. Double‑click it and follow the steps:
  * No administrator rights are needed.
  * It installs to `%LOCALAPPDATA%\Programs\Beaver`; you can choose another folder.
  * It adds a Start‑menu entry, an optional desktop shortcut, and an entry in Settings → Apps.
* **`Beaver-0.4.2-portable.exe`** is a single file that runs without installing, for example from a USB stick. Each start takes a few seconds longer while it unpacks.

The downloads aren't code‑signed, so Windows SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**.

#### Uninstall on Windows

Any of these removes Beaver:

* **Settings → Apps → Installed apps → Beaver → Uninstall** (on Windows 10: Apps & features).
* **Start menu → Uninstall Beaver**.
* In the app: **Help → Uninstall Beaver…**.

The uninstaller removes the program, its shortcuts and its file association. It then asks whether to delete your settings (`%APPDATA%\Beaver`) as well; choose No to keep them for a later reinstall. Add `/S` for a silent uninstall.

The portable version has no uninstaller: delete the `.exe`, and `%APPDATA%\Beaver` if you want the settings gone too.

### Mac (macOS 12 Monterey or newer, Intel or Apple Silicon)

**`Beaver-0.4.2-mac.dmg`** works on any Mac that runs macOS 12 Monterey or newer. It is one app for both Intel and Apple Silicon (M1 and later) processors.

1. Double‑click the `.dmg`. A window opens with Beaver and your Applications folder.
2. Drag **Beaver** onto **Applications**, then eject the "Beaver" disk (the ⏏ in the Finder sidebar).
3. Open Beaver from Applications or Launchpad.

**The first time only**, macOS will warn you, because Beaver isn't notarized by Apple (that needs a paid Apple Developer account):

* **macOS 15 Sequoia and newer:** the message says "Apple could not verify Beaver…". Click **Done**, then open **System Settings → Privacy & Security**. Scroll down to "Beaver was blocked…", click **Open Anyway**, and confirm with your password.
* **macOS 12 to 14:** Control‑click (or right‑click) Beaver in Applications, choose **Open**, then click **Open**.

After that it opens normally. If macOS ever says Beaver "is damaged", the download was changed on the way. Download it again, or run `xattr -cr /Applications/Beaver.app` in Terminal.

The C4 Pro's USB port appears as `/dev/cu.usbserial…` or `/dev/cu.wchusbserial…`. Recent macOS versions include the driver for the CH340 USB‑serial chip. If no port appears, install the chip maker's driver.

#### Uninstall on a Mac

* In the app: **Help → Uninstall Beaver…**. It moves Beaver to the Trash, and can also delete your settings.
* Or drag **Beaver** from Applications to the Trash. Settings are kept in `~/Library/Application Support/Beaver`; delete that folder too if you want them gone.

### Build the downloads yourself

```bash
npm run dist:win
```

This builds the app with electron-builder and stamps Beaver's icon and version into `Beaver.exe`. It then compiles the installer from `build/installer.nsi` with NSIS, and wraps the portable `.exe`. On Linux or macOS it needs `makensis` (NSIS 3) installed, and no Wine. On Windows, `npm run dist` builds electron-builder's own installer instead.

```bash
npm run dist:mac
```

This builds `dist/Beaver-<version>-mac.dmg`. On a Mac it runs electron-builder's DMG build. On Linux it needs no Mac:
1. It packs the Intel and Apple Silicon apps.
2. It merges them into one universal app, using `llvm-lipo`.
3. It ad‑hoc signs the app with [rcodesign](https://github.com/indygreg/apple-platform-rs).
4. It builds the disk image with `mkfs.hfsplus` (package `hfsprogs`) and Mozilla's [libdmg-hfsplus](https://github.com/mozilla/libdmg-hfsplus) (`hfsplus` and `dmg`).

The finished disk shows Beaver next to an Applications link, laid out by `build/dmg/DS_Store`; `tools/make-dmg-layout.py` regenerates that file. For a download that opens without the Gatekeeper warning, sign and notarize it with an Apple Developer ID (rcodesign can do both).

### Web version (open in a browser, share by email)

Beaver also runs as a web page, so you can email a link instead of an installer: **<https://rgriese.github.io/beaver1/app/>**. In **Google Chrome or Microsoft Edge on a computer** it does everything the desktop app does, including connecting to the C4 Pro over USB. Other browsers, phones and tablets can design, preview and save `.nc` files and use the Simulator, but cannot control the machine.

- Designs, settings and the material library are saved in each person's own browser. Nothing is uploaded.
- After the first visit it also works offline. In Chrome or Edge, the install icon in the address bar adds Beaver to the Start menu or Dock like a normal app.
- Keep the Beaver tab open while a carve runs: closing it stops the machine. Beaver keeps the screen awake during a job and asks before the tab is closed.
- The first time you click **Connect**, the browser lists the serial ports: pick the C4 Pro (often `USB-SERIAL CH340`). After that Beaver reuses it.

The copy on GitHub Pages lives in `docs/app`. After changing anything in `src/`, rebuild it and commit the result:

```bash
node tools/build-web.mjs --out docs/app
```

GitHub Pages serves the `docs` folder of `main` (Settings → Pages → Deploy from a branch → main, /docs): `docs/index.html` is the download page and `docs/app/` the web version.

To publish it on [Firebase Hosting](https://firebase.google.com/docs/hosting) (Google, free plan) instead:

```bash
node tools/build-web.mjs
```

That writes the site to `dist/web`. Publish it with the Firebase CLI (`firebase.json` is included):

```bash
npx firebase-tools deploy --only hosting --project YOUR-PROJECT-ID
```

or without the CLI, with an OAuth access token that has the `firebase.hosting` scope:

```bash
FIREBASE_TOKEN=... node tools/deploy-firebase.mjs YOUR-PROJECT-ID
```

The site is then at `https://YOUR-PROJECT-ID.web.app`. Any other HTTPS host works too: `dist/web` is plain static files. USB control needs HTTPS (or `localhost`).

### Run from source (for development)


1. Install **Node.js 22 LTS or newer** from <https://nodejs.org>.
2. Open a terminal in this folder and run:

```bash
npm install
```

```bash
npm start
```

### Connecting the C4 Pro

1. Plug in USB and power on the machine. If no port appears (Device Manager → Ports on Windows; `ls /dev/cu.*` in Terminal on a Mac), install the USB‑serial driver supplied by AtomStack.
2. In the **CNC router** workspace, click **Connect** in the right panel (in the laser workspace, use the **Laser** tab) and choose the port (COM… on Windows, cu.usbserial… on a Mac). The default speed is 115200 baud.
3. AtomStack doesn't document limit switches for the C4 Pro. Beaver reads `$22` when it connects: if homing is off, skip **Home** and set zero by jogging to the corner of your material. For laser jobs, move the head to where you want the job and use **Start from: Current position**.
4. Always **Frame** first. Use a low‑power **Material test** before burning anything valuable. Wear laser safety glasses that match the module's wavelength, and never leave a running job unattended.

No hardware handy? Click **Simulator** to connect to a built‑in GRBL emulator. It matches the active device profile (GRBL 1.1 or 0.9, spindle or laser mode) and runs full jobs, including pause, resume, stop and alarms.

---

## Features

**Design**
* Tools: Select, Node edit, Line/polyline, Rectangle, Ellipse, Polygon/star and Text, with rulers, grid and snapping.
* Numeric position and size with a 9‑point anchor, rotation and an aspect lock.
* Text with 9 built‑in single‑line Hershey fonts (ideal for fast engraving) plus all installed Windows TrueType/OpenType fonts, font collections (.ttc) and PostScript Type 1 fonts (.pfb). Options: alignment, letter and line spacing, bold/italic, and weld.
* Import SVG (paths, shapes, groups, `<use>`, transforms, embedded images, colour‑to‑layer mapping), DXF (lines, polylines with bulges, arcs, circles, ellipses, splines, blocks, units), images (PNG, JPG, BMP, GIF, WebP), and drag‑and‑drop or clipboard paste.
* Arrange: group/ungroup, align, distribute, mirror, rotate, z‑order and centre on bed.
* Shape tools: convert to path, close paths, break apart, weld/union, difference, intersection, offset (in, out, both), grid array and circular array.
* Image settings: brightness, contrast, gamma, invert, enhance and a live preview. **Trace image** turns a bitmap into vector outlines.
* Undo/redo (200 steps), autosave with crash recovery, `.bfp` project files and SVG export.

**Cuts / layers**
* 30 colour layers, each with mode **Line**, **Fill**, **Offset Fill** or **Image**.
* Per‑layer settings: speed, max/min power, passes, Z offset and Z step per pass, air assist (M8/M9), output and show toggles.
* Line: kerf offset and holding tabs.
* Fill: line interval, scan angle, bidirectional, cross‑hatch, overscan, and fill‑all‑together vs. each shape separately.
* Image: Threshold, Ordered (Bayer), Floyd–Steinberg, Jarvis, Stucki, Atkinson, Sierra, Halftone, and Grayscale with variable power.
* Cut optimisation: inner shapes first, shortest travel, best start point and reversing open paths.
* A materials **Library** for saving and applying layer presets, with import/export.

**Laser control**
* Web Serial connection with character‑counting streaming (or line‑by‑line sync mode).
* Live position and state, Home (if fitted), Unlock, **Frame** (laser off or low power), **Preview**, **Start**, **Pause/Resume** and **Stop**.
* Pausing on GRBL 1.1 switches the laser off during the hold. On GRBL 0.9 it pauses at the next safe point instead.
* Start from: Absolute coordinates, User origin or Current position, with a 9‑point job origin and a *cut selected graphics only* option.
* Move tab: jog pad with step sizes, Z jog, set/go/clear user origin, go to X/Y and hold‑to‑fire (disabled unless enabled in Device settings).
* Console with command history and quick buttons (`$$`, `$I`, `$G`, `$#`, `$X`, `?`, `M5`).
* Preview with play/scrub, travel display and time, length and size estimates from a GRBL‑style acceleration planner.
* Save G‑code, and run an existing G‑code file.
* **Material test** generator: a speed × power grid with labels.
* Device profiles: AtomStack C4 Pro (laser module), Generic GRBL 1.1, GRBL 0.9 and Marlin. Settings include work area, origin corner, G‑code style, S‑max, baud, buffer size, travel speed, acceleration, return‑to‑origin, custom start/end G‑code and rotary.
* The PC is kept from sleeping while a job runs.

### Not included (compared with LightBurn)

* Camera alignment and overlay
* Print‑and‑cut
* Variable or serial‑number text, and text on a path
* Nesting
* Galvo (EZCad) and Ruida/DSP controllers
* Multi‑language UI

---

## Development

```bash
npm test
```

This runs the unit tests (geometry, importers, planner, G‑code, estimator, streaming against the simulator, router CAM, feeds and speeds, multiple passes, homing, zeroing and probing).

```bash
npm run web
```

This serves the UI at <http://localhost:5173> for Chrome or Edge. Web Serial works there too.

```
electron/        main process (window, file dialogs, fonts, serial-port chooser) + preload bridge
src/index.html   app shell
src/js/core/     geometry, document model, SVG/DXF import, text, images, fill, planner, G-code, estimator
                 cam.js (router CAM: materials, feeds/speeds, relief/pocket/profile toolpaths, .nc output),
                 gcode3d.js (3D G-code reader + time estimate), stocksim.js (material-removal simulation)
src/js/machine/  serial transport, GRBL/Marlin controller + streaming (homing, zero, probing), GRBL simulator
src/js/ui/       canvas view, actions, dialogs, panels; router.js (router workspace + Carve wizard), viewer3d.js
src/vendor/      opentype.js, Clipper, Hershey font data, three.js (see THIRD_PARTY_NOTICES.md)
tests/           node:test suites
```

**Testing status:** all functionality was tested against the built‑in GRBL simulator, in Chromium, and in Electron 45. It has **not yet been run on a physical C4 Pro**, laser or router:

* With the laser, do the first burns at low power, Frame first, and keep a hand near the machine's power switch.
* With the router, do the first carvings in soft wood or foam. Check zero with **Go to zero** before carving, and keep a hand near the power switch.
* The suggested feeds and speeds are conservative starting points from general chip‑load guidance, not values measured on this machine. Listen to the cut and adjust.

Beaver is an independent project. It isn't affiliated with LightBurn Software or AtomStack.
