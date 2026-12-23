"""Write build/dmg/DS_Store: the Finder window layout of the Mac disk image (icon positions,
window size, no toolbar). Run once when the layout changes:  pip install ds_store; python3 tools/make-dmg-layout.py
build-mac.mjs copies the result into the image as .DS_Store, so building needs no Python."""
import os
from ds_store import DSStore

out = os.path.join(os.path.dirname(__file__), '..', 'build', 'dmg', 'DS_Store')
W, H = 560, 360
if os.path.exists(out):
    os.remove(out)
with DSStore.open(out, 'w+') as d:
    d['.']['bwsp'] = {
        'WindowBounds': '{{240, 160}, {%d, %d}}' % (W, H),
        'ShowToolbar': False, 'ShowStatusBar': False, 'ShowPathbar': False, 'ShowSidebar': False,
        'ShowTabView': False, 'ContainerShowSidebar': False, 'PreviewPaneVisibility': False, 'SidebarWidth': 0,
    }
    d['.']['icvp'] = {
        'viewOptionsVersion': 1, 'arrangeBy': 'none', 'iconSize': 112.0, 'textSize': 14.0,
        'labelOnBottom': True, 'showIconPreview': True, 'showItemInfo': False,
        'gridSpacing': 100.0, 'gridOffsetX': 0.0, 'gridOffsetY': 0.0, 'scrollPositionX': 0.0, 'scrollPositionY': 0.0,
        'backgroundType': 1, 'backgroundColorRed': 0.965, 'backgroundColorGreen': 0.945, 'backgroundColorBlue': 0.910,
    }
    d['.']['icvl'] = ('type', b'icnv')
    d['.']['vSrn'] = ('long', 1)
    d['Beaver.app']['Iloc'] = (150, 165)
    d['Applications']['Iloc'] = (410, 165)
print('wrote', os.path.abspath(out), os.path.getsize(out), 'bytes')
