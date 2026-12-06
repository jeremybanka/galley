import fs from "node:fs/promises"
import { isBuiltin } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { compile } from "@mdx-js/mdx"
import { build, type Plugin } from "esbuild"
import remarkFrontmatter from "remark-frontmatter"
import remarkGfm from "remark-gfm"
import remarkMdx from "remark-mdx"
import type { PluggableList } from "unified"

import { markdownNodes } from "./markdown-nodes.ts"
import { consumeFrontmatter } from "./frontmatter.ts"
import { recoverDocument, type PreviewFailure } from "./editor/recovery.ts"
import { previewNodes } from "./editor/preview-nodes.ts"
import { eraseTypes } from "./editor/erase-types.ts"
import { mdxParserOptions } from "./editor/document.ts"
import { codeValue, renderMarkdown } from "./runtime.ts"
import type {
	CompileOptions,
	Component,
	ComponentPreview,
	DocumentPreview,
	PreviewOptions,
} from "./types.ts"

export async function compileMarkdown(
	input: string,
	options: CompileOptions = {},
): Promise<string> {
	return (await compileDocument(input, options, false)).markdown
}

/** Evaluate once and capture the Markdown produced by each authored component. */
export function previewMarkdown(
	input: string,
	options: PreviewOptions = {},
): Promise<DocumentPreview> {
	return compileDocument(input, options, true)
}

/** Recover editor previews without weakening the compile/write API. */
export async function previewEditorMarkdown(input: string, source: string) {
	const recovered = recoverDocument(source)
	const errors: PreviewFailure[] = recovered.errors.map((error) => ({
		...error,
		file: path.resolve(input),
	}))
	const result = await compileDocument(
		input,
		{ source: recovered.source },
		true,
		errors,
	)
	return { ...result, errors }
}

async function compileDocument(
	input: string,
	options: PreviewOptions,
	capture: boolean,
	errors?: PreviewFailure[],
): Promise<DocumentPreview> {
	const inputPath = path.resolve(input)
	const dependencies = new Set<string>([inputPath])
	const extension = import.meta.url.endsWith(".ts") ? "ts" : "mjs"
	const runtimePath = fileURLToPath(
		new URL(`./jsx-runtime.${extension}`, import.meta.url),
	)
	const indexPath = fileURLToPath(
		new URL(`./index.${extension}`, import.meta.url),
	)
	const skipResolution = Symbol("galley:resolve")
	const codeImports: Plugin = {
		name: "galley:code-imports",
		setup(build) {
			build.onResolve({ filter: /.*/ }, async (args) => {
				if (args.pluginData === skipResolution || args.with.type !== "code")
					return undefined
				for (const key of Object.keys(args.with)) {
					if (key !== "type" && key !== "lang")
						throw new Error(`Unknown code import attribute: ${key}`)
				}
				const resolved = await build.resolve(args.path, {
					resolveDir: args.resolveDir,
					kind: args.kind,
					pluginData: skipResolution,
				})
				if (resolved.errors.length) return { errors: resolved.errors }
				if (resolved.external)
					throw new Error(`Cannot read code from external import ${args.path}.`)
				return { path: resolved.path, namespace: "galley:code" }
			})
			build.onLoad({ filter: /.*/, namespace: "galley:code" }, async (args) => {
				dependencies.add(args.path)
				const source = await fs.readFile(args.path, "utf8")
				const lang = args.with.lang ?? path.extname(args.path).slice(1)
				if (/[\r\n`]/.test(lang))
					throw new Error(
						"Code languages cannot contain newlines or backticks.",
					)
				return {
					contents: `export default function Code(props) { for (const key of Object.keys(props)) { if (key !== "key") throw new Error('Unsupported property "' + key + '" on a code import.') } return ${JSON.stringify({ type: "code", lang, value: codeValue(source) })} }`,
					loader: "js",
					watchFiles: [args.path],
				}
			})
		},
	}
	const documents: Plugin = {
		name: "galley:documents",
		setup(build) {
			build.onLoad({ filter: /\.mdx?$/ }, async (args) => {
				if (Object.keys(args.with).length > 0) return undefined
				dependencies.add(args.path)
				const remarkPlugins: PluggableList = [
					remarkGfm,
					remarkFrontmatter,
					consumeFrontmatter,
					[markdownNodes, { previews: capture, recover: errors !== undefined }],
				]
				if (args.path.endsWith(".mdx"))
					remarkPlugins.unshift([remarkMdx, mdxParserOptions], eraseTypes)
				return {
					contents: String(
						await compile(
							{
								path: args.path,
								value:
									args.path === inputPath && options.source !== undefined
										? options.source
										: await fs.readFile(args.path, "utf8"),
							},
							{
								format: args.path.endsWith(".mdx") ? "mdx" : "md",
								jsx: true,
								jsxImportSource: "galley.md",
								remarkPlugins,
								recmaPlugins: errors ? [previewNodes] : [],
							},
						),
					),
					loader: "jsx",
					resolveDir: path.dirname(args.path),
				}
			})
		},
	}
	const packages: Plugin = {
		name: "galley:packages",
		setup(build) {
			build.onResolve({ filter: /.*/ }, async (args) => {
				if (args.pluginData === skipResolution) return undefined
				if (
					args.path === "galley.md/jsx-runtime" ||
					args.path === "galley.md/jsx-dev-runtime"
				) {
					return { path: pathToFileURL(runtimePath).href, external: true }
				}
				if (args.path === "galley.md")
					return { path: pathToFileURL(indexPath).href, external: true }
				if (Object.keys(args.with).length > 0) return undefined
				if (
					isBuiltin(args.path) ||
					path.isAbsolute(args.path) ||
					args.path.startsWith(".")
				)
					return undefined
				const resolved = await build.resolve(args.path, {
					resolveDir: args.resolveDir,
					kind: args.kind,
					pluginData: skipResolution,
				})
				if (resolved.errors.length) return { errors: resolved.errors }
				if (!resolved.external) dependencies.add(resolved.path)
				return {
					path: resolved.external
						? resolved.path
						: pathToFileURL(resolved.path).href,
					external: true,
				}
			})
		},
	}
	const result = await build({
		entryPoints: [inputPath],
		bundle: true,
		platform: "node",
		format: "esm",
		jsx: "automatic",
		jsxImportSource: "galley.md",
		write: false,
		metafile: true,
		logLevel: "silent",
		target: "es2022",
		plugins: [...(options.plugins ?? []), codeImports, documents, packages],
	})
	const output = result.outputFiles[0]
	if (!output) throw new Error("The Markdown document did not compile.")
	// A fresh URL ensures write/check evaluates local component changes each time.
	const url = `data:text/javascript;base64,${Buffer.from(output.contents).toString("base64")}#${crypto.randomUUID()}`
	const document = (await import(url)) as { default?: Component }
	if (typeof document.default !== "function")
		throw new Error(`${inputPath} must export a document component.`)
	for (const file of Object.keys(result.metafile.inputs)) {
		if (!file.startsWith("galley:")) dependencies.add(path.resolve(file))
	}
	const components: ComponentPreview[] = []
	const markdown = await renderMarkdown(
		{ kind: "galley:element", type: document.default, props: {} },
		{ path: inputPath, directory: path.dirname(inputPath) },
		components,
		errors,
	)
	return { markdown, components, dependencies: [...dependencies] }
}
