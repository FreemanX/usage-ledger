/**
 * Import modules from an extension's lib/ directory so that /reload picks up edits.
 *
 * pi's extension loader serves cached native ESM modules after /reload: both a static
 * import and a `?reload=<ts>` query on the file URL stay cached. Staging the lib/
 * modules into a temp dir named by the hash of their contents gives changed sources a
 * new path so modules that import each other reload together.
 *
 * The hash dirs live under a per-user root (mode 0700) in the system temp dir. Because
 * the hash is predictable from the package contents, the root is verified to be owned
 * by this user and closed to others before anything under it is imported. On platforms
 * without process.getuid (such as Windows), no temp dir is created and modules are
 * imported directly from libDir (edits then require a pi restart instead of /reload).
 *
 * Known limits: one small temp dir per distinct lib version on POSIX, never cleaned up;
 * an edit to THIS file still needs a pi restart (it is itself loaded by pi's loader).
 */

import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function privateRoot(): string | null {
	const uid = process.getuid?.();
	// Without a uid (e.g. Windows), skip staging instead of using a shared temp root.
	if (uid === undefined) return null;
	const root = join(tmpdir(), `pi-ext-lib-${uid}`);
	try {
		mkdirSync(root, { mode: 0o700 });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
	const st = lstatSync(root);
	if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) {
		throw new Error(`${root} is not a directory private to this user`);
	}
	return root;
}

export interface StagedLib {
	dir: string;
	load<T>(file: string): Promise<T>;
}

/** Stage `libDir` once (on POSIX) and return a loader for modules in it. */
export function stageLib(libDir: string): StagedLib {
	const root = privateRoot();
	let dir = libDir;
	if (root !== null) {
		const modules = readdirSync(libDir)
			.filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"))
			.sort();
		const hash = createHash("sha1");
		for (const f of modules) hash.update(f).update(readFileSync(join(libDir, f)));
		dir = join(root, hash.digest("hex").slice(0, 12));
		if (!existsSync(dir)) {
			// Copy into a scratch dir, then rename: concurrent sessions never see a half copy.
			const scratch = mkdtempSync(`${dir}-tmp-`);
			try {
				for (const f of modules) copyFileSync(join(libDir, f), join(scratch, f));
				try {
					renameSync(scratch, dir);
				} catch {
					rmSync(scratch, { recursive: true, force: true }); // another session won the race
				}
			} catch (err) {
				rmSync(scratch, { recursive: true, force: true });
				throw err;
			}
		}
	}
	return {
		dir,
		load: <T>(file: string): Promise<T> => import(pathToFileURL(join(dir, file)).href) as Promise<T>,
	};
}

export function loadLib<T>(libDir: string, file: string): Promise<T> {
	return stageLib(libDir).load<T>(file);
}
