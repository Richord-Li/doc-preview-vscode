import os
import json
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(ROOT, "package.json"), "r", encoding="utf-8") as f:
    pkg = json.load(f)

name = pkg["name"]
publisher = pkg["publisher"]
version = pkg["version"]
display_name = pkg["displayName"]
desc = pkg["description"]
out_vsix = os.path.join(ROOT, f"{name}-{version}.vsix")

CONTENT_TYPES = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
"""

MANIFEST = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{name}" Version="{version}" Publisher="{publisher}" />
    <DisplayName>{display_name}</DisplayName>
    <Description xml:space="preserve">{desc}</Description>
    <Tags>office,docx,pdf,preview,viewer</Tags>
    <Categories>Visualization,Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
"""

with zipfile.ZipFile(out_vsix, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", CONTENT_TYPES)
    zf.writestr("extension.vsixmanifest", MANIFEST)
    for fname in ("package.json", "extension.js", "README.md", "LICENSE"):
        fpath = os.path.join(ROOT, fname)
        if os.path.exists(fpath):
            zf.write(fpath, f"extension/{fname}")

print(f"[OK] Built VSIX: {out_vsix} ({os.path.getsize(out_vsix)} bytes)")
