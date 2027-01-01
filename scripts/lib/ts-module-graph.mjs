import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import ts from 'typescript'

export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const SOURCE_EXT_SET = new Set(SOURCE_EXTENSIONS)
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.worktrees', 'target'])

export function isWithinDir(targetPath, parentDir) {
  const normalizedTarget = normalize(targetPath)
  const normalizedParent = normalize(parentDir).replace(/\/$/, '')
  return normalizedTarget === normalizedParent || normalizedTarget.startsWith(`${normalizedParent}/`)
}

export function collectFilesWithExtensions(dir, extensions = SOURCE_EXT_SET) {
  if (!existsSync(dir)) return []
  const stat = statSync(dir)
  if (stat.isFile()) {
    const dot = dir.lastIndexOf('.')
    return dot !== -1 && extensions.has(dir.slice(dot)) ? [dir] : []
  }
  const results = []
  for (const name of readdirSync(dir)) {
    if (IGNORED_DIRS.has(name)) continue
    const full = join(dir, name)
    const entryStat = statSync(full)
    if (entryStat.isDirectory()) {
      results.push(...collectFilesWithExtensions(full, extensions))
    } else {
      const dot = full.lastIndexOf('.')
      if (dot !== -1 && extensions.has(full.slice(dot))) {
        results.push(full)
      }
    }
  }
  return results
}

export function getScriptKind(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

export function parseSourceAst(filePath, content = readFileSync(filePath, 'utf8')) {
  return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(filePath))
}

function isImportMetaGlobCall(node) {
  if (!ts.isCallExpression(node)) return false
  const expr = node.expression
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'glob') return false
  return ts.isMetaProperty(expr.expression) && expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword
}

/**
 * Extracts all static imports, re-exports, dynamic import() calls, TS import() types,
 * and import.meta.glob() patterns using the TypeScript AST.
 */
export function extractModuleReferences(filePath, content = readFileSync(filePath, 'utf8')) {
  const ast = parseSourceAst(filePath, content)
  const imports = []
  const globs = []
  const dynamicWarnings = []

  function recordSpecifier(node, specifierNode, { typeOnly = false, dynamic = false } = {}) {
    if (!specifierNode) return
    if (ts.isStringLiteralLike(specifierNode)) {
      imports.push({
        specifier: specifierNode.text,
        typeOnly,
        dynamic,
        pos: node.getStart(ast),
      })
      return
    }
    if (dynamic) {
      dynamicWarnings.push({
        expression: specifierNode.getText(ast),
        pos: node.getStart(ast),
      })
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const typeOnly = Boolean(node.importClause?.isTypeOnly)
      recordSpecifier(node, node.moduleSpecifier, { typeOnly, dynamic: false })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      recordSpecifier(node, node.moduleSpecifier, { typeOnly: Boolean(node.isTypeOnly), dynamic: false })
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      recordSpecifier(node, node.arguments[0], { typeOnly: false, dynamic: true })
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      recordSpecifier(node, node.argument.literal, { typeOnly: true, dynamic: false })
    } else if (isImportMetaGlobCall(node)) {
      const firstArg = node.arguments[0]
      if (firstArg && ts.isStringLiteralLike(firstArg)) {
        globs.push(firstArg.text)
      } else if (firstArg && ts.isArrayLiteralExpression(firstArg)) {
        for (const elem of firstArg.elements) {
          if (ts.isStringLiteralLike(elem)) {
            globs.push(elem.text)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(ast)
  return { ast, imports, globs, dynamicWarnings }
}

export function createViteAliases(srcDir, { includeDevAliases = false } = {}) {
  return {
    ...(includeDevAliases ? { '@tauri-apps/api/core': join(srcDir, 'workspace/debugNativeCore.ts') } : {}),
    '@hiven/plugin': join(srcDir, 'plugin-sdk.ts'),
    '@hiven/plugin-ui/icons': join(srcDir, 'plugin-ui-icons.ts'),
    '@hiven/plugin-ui': join(srcDir, 'plugin-ui.tsx'),
  }
}

export function stripQuerySuffix(rawSpecifier) {
  return rawSpecifier.replace(/\?[^'"]*$/, '')
}

function probeCandidateFile(targetBase, extensions = SOURCE_EXTENSIONS) {
  for (const ext of extensions) {
    if (targetBase.endsWith(ext) && existsSync(targetBase) && statSync(targetBase).isFile()) {
      return targetBase
    }
  }
  for (const ext of extensions) {
    const withExt = targetBase + ext
    if (existsSync(withExt) && statSync(withExt).isFile()) {
      return withExt
    }
  }
  for (const ext of extensions) {
    const indexCandidate = join(targetBase, `index${ext}`)
    if (existsSync(indexCandidate) && statSync(indexCandidate).isFile()) {
      return indexCandidate
    }
  }
  if (existsSync(targetBase) && statSync(targetBase).isFile()) {
    return targetBase
  }
  return null
}

/**
 * Resolves a module specifier to an absolute file path in the repo if it maps to local source,
 * or returns null for external npm/node packages.
 */
export function resolveRepoSpecifier(rawSpecifier, fromFile, srcDir, options = {}) {
  const specifier = stripQuerySuffix(rawSpecifier)
  const aliases = createViteAliases(srcDir, options)
  const aliasKeys = Object.keys(aliases).sort((a, b) => b.length - a.length)

  for (const alias of aliasKeys) {
    if (specifier === alias || specifier.startsWith(`${alias}/`)) {
      const rest = specifier.slice(alias.length)
      const targetBase = rest ? join(aliases[alias], rest) : aliases[alias]
      return probeCandidateFile(targetBase)
    }
  }

  if (specifier.startsWith('@/')) {
    const targetBase = join(srcDir, specifier.slice(2))
    return probeCandidateFile(targetBase) ?? normalize(targetBase)
  }

  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    return null
  }

  const targetBase = specifier.startsWith('/')
    ? normalize(specifier)
    : normalize(join(dirname(fromFile), specifier))
  return probeCandidateFile(targetBase) ?? targetBase
}

function globPartToRegex(part) {
  let pattern = '^'
  let i = 0
  while (i < part.length) {
    const ch = part[i]
    if (ch === '*') {
      pattern += '[^/]*'
    } else if (ch === '{') {
      const end = part.indexOf('}', i)
      if (end === -1) {
        pattern += '\\{'
        i++
        continue
      }
      const alternatives = part.slice(i + 1, end).split(',')
      pattern += '(' + alternatives.map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')'
      i = end
    } else if (ch === '?') {
      pattern += '.'
    } else {
      pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
    i++
  }
  pattern += '$'
  return new RegExp(pattern)
}

export function expandGlobPattern(rawPattern, fromFile, srcDir, extensions = SOURCE_EXT_SET) {
  const pattern = stripQuerySuffix(rawPattern)
  if (pattern.startsWith('!')) return []
  const startDir = pattern.startsWith('@/')
    ? srcDir
    : dirname(fromFile)
  const effectivePattern = pattern.startsWith('@/') ? pattern.slice(2) : pattern
  const parts = effectivePattern.split('/')
  const results = new Set()

  function walkParts(currentDir, index) {
    if (index >= parts.length || !existsSync(currentDir)) return
    const part = parts[index]
    const isLast = index === parts.length - 1

    if (part === '.') {
      walkParts(currentDir, index + 1)
      return
    }
    if (part === '..') {
      walkParts(normalize(join(currentDir, '..')), index + 1)
      return
    }
    if (part === '**') {
      if (!isLast) {
        walkParts(currentDir, index + 1)
      }
      let entries
      try {
        entries = readdirSync(currentDir)
      } catch {
        return
      }
      for (const name of entries) {
        if (IGNORED_DIRS.has(name)) continue
        const full = join(currentDir, name)
        const stat = statSync(full)
        if (stat.isDirectory()) {
          walkParts(full, index)
        } else if (isLast) {
          const dot = full.lastIndexOf('.')
          if (dot !== -1 && extensions.has(full.slice(dot))) results.add(full)
        }
      }
      return
    }

    if (part.includes('*') || part.includes('{') || part.includes('?')) {
      const regex = part === '*' ? null : globPartToRegex(part)
      let entries
      try {
        entries = readdirSync(currentDir)
      } catch {
        return
      }
      for (const name of entries) {
        if (IGNORED_DIRS.has(name)) continue
        if (regex && !regex.test(name)) continue
        const full = join(currentDir, name)
        const stat = statSync(full)
        if (isLast) {
          if (stat.isFile()) {
            const dot = full.lastIndexOf('.')
            if (dot !== -1 && extensions.has(full.slice(dot))) results.add(full)
          }
        } else if (stat.isDirectory()) {
          walkParts(full, index + 1)
        }
      }
      return
    }

    const next = join(currentDir, part)
    if (!existsSync(next)) return
    const stat = statSync(next)
    if (isLast) {
      if (stat.isFile()) {
        const dot = next.lastIndexOf('.')
        if (dot !== -1 && extensions.has(next.slice(dot))) results.add(next)
      }
    } else if (stat.isDirectory()) {
      walkParts(next, index + 1)
    }
  }

  walkParts(startDir, 0)
  return [...results]
}
