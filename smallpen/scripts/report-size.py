"""Report actual release archive sizes and reject duplicate editor resources."""

from pathlib import Path
import os
import sys
import tarfile
import zipfile


def contents(path):
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as archive:
            for entry in archive.infolist():
                yield entry.filename.replace("\\", "/"), entry.file_size
    else:
        with tarfile.open(path, "r:gz") as archive:
            for entry in archive:
                yield entry.name, entry.size


def report(path):
    files = list(contents(path))
    size = sum(length for _, length in files)
    mib = 1024**2
    line = (f"**{path.name}** — {path.stat().st_size / mib:.1f} MiB download, "
            f"{size / mib:.1f} MiB unpacked")
    print(line)
    if summary := os.getenv("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as out:
            print(line, file=out, end="\n\n")
    for name, _ in files:
        if "/frontend/resources/public/" in name and (
            "/images/features/" in name or "/rendering-runtime/" in name
            or name.endswith(("/render-wasm.wasm", ".map"))
        ):
            raise SystemExit(f"Unexpected editor resource in {path}: {name}")


if __name__ == "__main__":
    for argument in sys.argv[1:]:
        report(Path(argument))
