# Rule reference

## TARBALL INTEGRITY

**TARBALL_INTEGRITY** · artifact · default ERROR · artifact

Checks gzip, tar headers and portable file paths without extracting the archive.

Rebuild a valid npm tarball with npm pack.

## ARCHIVE INVALID

**ARCHIVE_INVALID** · artifact · default ERROR · artifact

The input could not be decoded safely as an npm tarball.

Rebuild with npm pack or check the tarball for corruption.

## UNSAFE ARCHIVE PATH

**UNSAFE_ARCHIVE_PATH** · artifact · default ERROR · artifact

Rejects unsafe paths, links, special files and conflicting paths.

Repack with regular files and portable package-relative paths.

## PACKAGE JSON INVALID

**PACKAGE_JSON_INVALID** · artifact · default ERROR · artifact

The tarball needs a readable JSON object at package/package.json.

Fix package.json, then rebuild the tarball.

## PACKAGE METADATA INVALID

**PACKAGE_METADATA_INVALID** · metadata · default ERROR · artifact

Validates name, version, module type, engines, workspace and packing fields.

Correct the indicated package.json field and rebuild the tarball.

## PACKAGE METADATA RECOMMENDED

**PACKAGE_METADATA_RECOMMENDED** · metadata · default WARNING · artifact

Reviews license and repository metadata and essential documentation.

Add accurate metadata and include relevant documentation in the tarball.

## ENTRY POINT MISSING

**ENTRY_POINT_MISSING** · exports · default ERROR · artifact

Validates main and module against the published files.

Build first, then check files, .npmignore and .gitignore, or correct the entry point.

## EXPORT TARGET MISSING

**EXPORT_TARGET_MISSING** · exports · default ERROR · artifact

Validates package mappings, condition trees and wildcard targets.

Include the generated target in the tarball or update the mapping. Use null to block a subpath.

## MODULE FORMAT MISMATCH

**MODULE_FORMAT_MISMATCH** · exports · default WARNING · artifact

Looks for parse issues and a synchronous require target that uses top-level await.

Align file extensions and type metadata with the delivered JavaScript and exercise the advertised entry points.

## TYPE DECLARATION MISSING

**TYPE_DECLARATION_MISSING** · typescript · default ERROR · artifact

Checks advertised declaration files, conditional resolution, formats and relative declaration references.

Package the generated declarations, use format-specific types mappings and run a TypeScript consumer probe.

## DEPENDENCY SPEC INVALID

**DEPENDENCY_SPEC_INVALID** · dependencies · default ERROR · artifact

Checks npm dependency declarations and flags nonportable local/workspace specs.

Use a valid npm package name and published dependency spec. Rewrite workspace protocols before packing.

## RUNTIME DEPENDENCY UNDECLARED

**RUNTIME_DEPENDENCY_UNDECLARED** · dependencies · default WARNING · artifact

Finds literal package references absent from installed dependency sections.

Correct the published reference or dependency declaration. Confirm optional and computed references in a consumer.

## DEV DEPENDENCY USED AT RUNTIME

**DEV_DEPENDENCY_USED_AT_RUNTIME** · dependencies · default WARNING · artifact

Finds published references to development-only dependencies.

Correct the published reference or dependency declaration. Confirm optional and computed references in a consumer.

## RUNTIME REFERENCE MISSING

**RUNTIME_REFERENCE_MISSING** · dependencies · default ERROR · artifact

Checks relative modules, package aliases and self-references.

Correct the published reference or dependency declaration. Confirm optional and computed references in a consumer.

## DEPENDENCY USAGE UNCERTAIN

**DEPENDENCY_USAGE_UNCERTAIN** · dependencies · default WARNING · artifact

Reports analysis gaps, possible unused dependencies and unguarded optional imports.

Correct the published reference or dependency declaration. Confirm optional and computed references in a consumer.

## CLI ENTRY MISSING

**CLI_ENTRY_MISSING** · cli · default ERROR · artifact

Validates bin paths, Node shebangs and portable command names.

Package the executable with a portable Node shebang and executable permission.

## SENSITIVE FILE INCLUDED

**SENSITIVE_FILE_INCLUDED** · secrets · default WARNING · artifact

Detects common sensitive filenames and recognizable credential patterns.

Remove the file from the package and rotate any exposed credentials. Allowlist reviewed paths as needed.

## PACKAGE SIZE EXCEEDED

**PACKAGE_SIZE_EXCEEDED** · packageSize · default WARNING · artifact

Compares compressed archive bytes with the configured budget.

Review the largest files and narrow the files allowlist or remove unnecessary generated assets.

## PACKAGE CONTENT REVIEW

**PACKAGE_CONTENT_REVIEW** · packageSize · default WARNING · artifact

Highlights large maps, unexpected binary files and nested package archives.

Review whether consumers need these artifacts and exclude them if appropriate.

## CONSUMER INSTALL FAILED

**CONSUMER_INSTALL_FAILED** · consumer · default ERROR · smoke

Installs the exact tarball in a clean consumer project.

Review npm output and publish portable dependency specs.

## ESM IMPORT FAILED

**ESM_IMPORT_FAILED** · consumer · default ERROR · smoke

Loads public runtime entries using ESM imports.

Build and package the advertised ESM target and its dependencies.

## CJS REQUIRE FAILED

**CJS_REQUIRE_FAILED** · consumer · default ERROR · smoke

Loads supported public runtime entries with require.

Fix advertised CommonJS resolution or mark the package ESM-only.

## CLI SMOKE FAILED

**CLI_SMOKE_FAILED** · cli · default ERROR · smoke

Runs explicitly configured help or version commands through installed npm shims.

Fix the published command entry and run the configured argument in a clean install.

## TYPESCRIPT COMPILE FAILED

**TYPESCRIPT_COMPILE_FAILED** · typescript · default ERROR · smoke

Compiles a temporary TypeScript consumer against the installed package.

Fix declaration resolution and include required declaration dependencies.
