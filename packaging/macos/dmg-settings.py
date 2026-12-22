"""Layout for the two Finder items. Run dmgbuild from the repository root."""

# Leave the signed bundle untouched. Hiding its extension writes FinderInfo.
files = [defines["app"]]
symlinks = {"Applications": "/Applications"}
icon = defines["app"] + "/Contents/Resources/FairEdit.icns"
format = "UDZO"
filesystem = "HFS+"
background = "packaging/macos/dmg/background.png"
window_rect = ((200, 125), (660, 380))
icon_locations = {"FairEdit.app": (159, 145), "Applications": (501, 145)}
icon_size = 128
text_size = 13
