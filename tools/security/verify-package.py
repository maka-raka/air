"""Verify the AIR release artifact without extracting or executing any files."""
import json
import re
import sys
import tarfile
from pathlib import PurePosixPath

ROOT_FILES = {"README.md", "LICENSE", "package.json", ".env.example"}
TEMPLATE_FILES = {
    "templates/claude/skills/air-delivery/SKILL.md",
    "templates/claude/skills/air-delivery/lenses.md",
    "templates/github/workflows/air-deploy.yml",
}
LENS = re.compile(r"templates/claude/agents/air-review-[a-z-]+\.md\Z")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def allowed(path):
    return (
        path in ROOT_FILES
        or path in TEMPLATE_FILES
        or LENS.fullmatch(path) is not None
        or (path.startswith("dist/src/") and path.endswith(".js") and not path.endswith(".test.js"))
    )


def verify(filename):
    with tarfile.open(filename, "r:gz") as archive:
        paths = set()
        for entry in archive.getmembers():
            path = PurePosixPath(entry.name)
            require(entry.isfile(), f"Unexpected archive member: {entry.name}")
            require(path.parts and path.parts[0] == "package", "Invalid package prefix")
            require(".." not in path.parts and str(path) == entry.name, "Invalid package path")
            relative = str(path.relative_to("package"))
            require(allowed(relative), f"Unexpected package file: {relative}")
            require(relative not in paths, f"Duplicate package file: {relative}")
            paths.add(relative)
        require(ROOT_FILES <= paths, "Required package metadata missing")
        require(TEMPLATE_FILES <= paths, "Required templates missing")
        manifest = json.load(archive.extractfile("package/package.json"))
        require(isinstance(manifest.get("bin"), dict) and bool(manifest["bin"]), "Package has no executable map")
        for target in manifest["bin"].values():
            require(isinstance(target, str) and target in paths, f"Missing executable: {target}")
            with archive.extractfile("package/" + target) as executable:
                require(executable.readline(128).rstrip() == b"#!/usr/bin/env node", f"Missing Node shebang: {target}")


if __name__ == "__main__":
    verify(sys.argv[1])
    print("AIR package archive verified")
