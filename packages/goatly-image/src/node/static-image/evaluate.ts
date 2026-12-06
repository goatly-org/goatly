/**
 * Finds the `<StaticImage>` elements of a module and evaluates their props at build time (what
 * gatsby-plugin-image does with Babel's `path.evaluate()`): literals, template literals, arrays,
 * objects, arithmetic, and `const` bindings of the scopes around the element.
 */

/** the props that decide the images (gatsby-plugin-image's SHARP_ATTRIBUTES) */
export const SHARP_ATTRIBUTES = new Set([
  `src`,
  `layout`,
  `formats`,
  `aspectRatio`,
  `quality`,
  `avifOptions`,
  `jpgOptions`,
  `pngOptions`,
  `webpOptions`,
  `blurredOptions`,
  `transformOptions`,
  `width`,
  `height`,
  `placeholder`,
  `tracedSVGOptions`,
  `sizes`,
  `backgroundColor`,
  `breakpoints`,
  `outputPixelDensities`,
])

/** the modules StaticImage is imported from */
export const IMAGE_MODULES = new Set([`gatsby-plugin-image`, `@goatly/image`])

export interface FoundImage {
  /** where the element's name ends (the props to add go there) */
  insertAt: number
  props: Record<string, any>
  /** the props whose values aren't known at build time */
  unresolved: string[]
  start: number
  end: number
}

type Node = { type: string; start: number; end: number; [key: string]: any }

type Value = unknown

class Unknown extends Error {}

function fail(): never {
  throw new Unknown()
}

/** the scopes (statement lists) around a node: innermost last */
type Scopes = Node[][]

function findConst(name: string, scopes: Scopes, seen: Set<Node>): Node | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    for (const statement of scopes[i]!) {
      const declaration =
        statement.type === `ExportNamedDeclaration` ? statement.declaration : statement
      if (declaration?.type !== `VariableDeclaration`) continue
      for (const declarator of declaration.declarations) {
        if (declarator.id?.type === `Identifier` && declarator.id.name === name) {
          if (declaration.kind !== `const` || !declarator.init || seen.has(declarator)) fail()
          return declarator
        }
      }
    }
  }
  return undefined
}

function propertyKey(property: Node, scopes: Scopes, seen: Set<Node>): string {
  if (property.computed) return String(evaluate(property.key, scopes, seen))
  if (property.key.type === `Identifier`) return property.key.name
  if (property.key.type === `Literal`) return String(property.key.value)
  return fail()
}

export function evaluate(
  node: Node | null | undefined,
  scopes: Scopes,
  seen = new Set<Node>(),
): Value {
  if (!node) return fail()
  switch (node.type) {
    case `Literal`:
      if (node.regex || typeof node.value === `bigint`) return fail()
      return node.value
    case `TemplateLiteral`: {
      let out = ``
      node.quasis.forEach((quasi: Node, i: number) => {
        out += quasi.value.cooked ?? fail()
        if (i < node.expressions.length) out += String(evaluate(node.expressions[i], scopes, seen))
      })
      return out
    }
    case `ArrayExpression`: {
      const out: Value[] = []
      for (const element of node.elements) {
        if (!element) out.push(undefined)
        else if (element.type === `SpreadElement`) {
          const spread = evaluate(element.argument, scopes, seen)
          if (!Array.isArray(spread)) fail()
          out.push(...spread)
        } else out.push(evaluate(element, scopes, seen))
      }
      return out
    }
    case `ObjectExpression`: {
      const out: Record<string, Value> = {}
      for (const property of node.properties) {
        if (property.type === `SpreadElement`) {
          const spread = evaluate(property.argument, scopes, seen)
          if (!spread || typeof spread !== `object`) fail()
          Object.assign(out, spread)
        } else if (property.kind === `init` && !property.method) {
          out[propertyKey(property, scopes, seen)] = evaluate(property.value, scopes, seen)
        } else fail()
      }
      return out
    }
    case `UnaryExpression`: {
      const value = evaluate(node.argument, scopes, seen) as any
      switch (node.operator) {
        case `-`:
          return -value
        case `+`:
          return +value
        case `!`:
          return !value
        case `~`:
          return ~value
        case `typeof`:
          return typeof value
        case `void`:
          return undefined
        default:
          return fail()
      }
    }
    case `BinaryExpression`: {
      const left = evaluate(node.left, scopes, seen) as any
      const right = evaluate(node.right, scopes, seen) as any
      switch (node.operator) {
        case `+`:
          return left + right
        case `-`:
          return left - right
        case `*`:
          return left * right
        case `/`:
          return left / right
        case `%`:
          return left % right
        case `**`:
          return left ** right
        case `<`:
          return left < right
        case `>`:
          return left > right
        case `<=`:
          return left <= right
        case `>=`:
          return left >= right
        case `==`:
          return left == right
        case `!=`:
          return left != right
        case `===`:
          return left === right
        case `!==`:
          return left !== right
        default:
          return fail()
      }
    }
    case `LogicalExpression`: {
      const left = evaluate(node.left, scopes, seen)
      switch (node.operator) {
        case `&&`:
          return left && evaluate(node.right, scopes, seen)
        case `||`:
          return left || evaluate(node.right, scopes, seen)
        case `??`:
          return left ?? evaluate(node.right, scopes, seen)
        default:
          return fail()
      }
    }
    case `ConditionalExpression`:
      return evaluate(node.test, scopes, seen)
        ? evaluate(node.consequent, scopes, seen)
        : evaluate(node.alternate, scopes, seen)
    case `MemberExpression`: {
      const object = evaluate(node.object, scopes, seen) as any
      if (object === null || object === undefined) {
        return node.optional ? undefined : fail()
      }
      const key = node.computed
        ? evaluate(node.property, scopes, seen)
        : node.property.type === `Identifier`
          ? node.property.name
          : fail()
      if (typeof object !== `object` || !Object.hasOwn(object, key as PropertyKey)) {
        if (Array.isArray(object) && key === `length`) return object.length
        if (typeof object === `string` && key === `length`) return object.length
        return fail()
      }
      return object[key as string]
    }
    case `ChainExpression`:
    case `ParenthesizedExpression`:
    case `TSAsExpression`:
    case `TSSatisfiesExpression`:
    case `TSNonNullExpression`:
    case `TSTypeAssertion`:
      return evaluate(node.expression, scopes, seen)
    case `Identifier`: {
      if (node.name === `undefined`) return undefined
      if (node.name === `NaN`) return NaN
      if (node.name === `Infinity`) return Infinity
      const declarator = findConst(node.name, scopes, seen)
      if (!declarator) return fail()
      seen.add(declarator)
      try {
        return evaluate(declarator.init, scopes, seen)
      } finally {
        seen.delete(declarator)
      }
    }
    default:
      return fail()
  }
}

/** the names StaticImage has in the module (`import { StaticImage as Image } …`, namespaces) */
function importedNames(program: Node): { names: Set<string>; namespaces: Set<string> } {
  const names = new Set<string>()
  const namespaces = new Set<string>()
  for (const statement of program.body) {
    if (statement.type !== `ImportDeclaration` || !IMAGE_MODULES.has(statement.source.value))
      continue
    if (statement.importKind === `type`) continue
    for (const specifier of statement.specifiers) {
      if (specifier.type === `ImportNamespaceSpecifier`) namespaces.add(specifier.local.name)
      else if (
        specifier.type === `ImportSpecifier` &&
        specifier.importKind !== `type` &&
        (specifier.imported.name ?? specifier.imported.value) === `StaticImage`
      ) {
        names.add(specifier.local.name)
      }
    }
  }
  return { names, namespaces }
}

function isStaticImage(name: Node, names: Set<string>, namespaces: Set<string>): boolean {
  if (name.type === `JSXIdentifier`) return names.has(name.name)
  return (
    name.type === `JSXMemberExpression` &&
    name.object.type === `JSXIdentifier` &&
    namespaces.has(name.object.name) &&
    name.property.name === `StaticImage`
  )
}

const SCOPE_BODIES = new Set([`Program`, `BlockStatement`, `StaticBlock`])

/** gatsby-plugin-image's normalizeProps: layout and placeholder in camelCase, formats lower case */
export function normalizeProps(props: Record<string, any>): Record<string, any> {
  const out = { ...props }
  const camel = (value: string) =>
    value.toLowerCase().replace(/[_-]+(\w)/g, (_m, c: string) => c.toUpperCase())
  if (typeof out.layout === `string`) out.layout = camel(out.layout)
  if (typeof out.placeholder === `string`) {
    out.placeholder = camel(out.placeholder)
    if (out.placeholder === `tracedSvg`) out.placeholder = `tracedSVG`
  }
  if (Array.isArray(out.formats)) {
    out.formats = out.formats.map((f: unknown) => (typeof f === `string` ? f.toLowerCase() : f))
  }
  return out
}

/** the StaticImage elements of a parsed module, with their props */
export function findStaticImages(program: Node): FoundImage[] {
  const { names, namespaces } = importedNames(program)
  if (!names.size && !namespaces.size) return []
  const found: FoundImage[] = []
  const scopes: Scopes = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (!node || typeof node !== `object`) return
    const n = node as Node
    if (typeof n.type !== `string`) return
    const scoped = SCOPE_BODIES.has(n.type) && Array.isArray(n.body)
    if (scoped) scopes.push(n.body)
    if (n.type === `JSXOpeningElement` && isStaticImage(n.name, names, namespaces)) {
      found.push(evaluateElement(n, [...scopes]))
    }
    for (const key in n) {
      if (key === `type` || key === `start` || key === `end`) continue
      const value = n[key]
      if (value && typeof value === `object`) visit(value)
    }
    if (scoped) scopes.pop()
  }
  visit(program)
  return found
}

function evaluateElement(element: Node, scopes: Scopes): FoundImage {
  const props: Record<string, any> = {}
  const unresolved: string[] = []
  for (const attribute of element.attributes) {
    if (attribute.type === `JSXSpreadAttribute`) {
      try {
        const spread = evaluate(attribute.argument, scopes)
        if (spread && typeof spread === `object`) {
          for (const [key, value] of Object.entries(spread)) {
            if (SHARP_ATTRIBUTES.has(key)) props[key] = value
          }
        }
      } catch (e) {
        if (!(e instanceof Unknown)) throw e
        // (spread props whose values are unknown: as in Gatsby, they don't count)
      }
      continue
    }
    const name: string =
      attribute.name.type === `JSXNamespacedName`
        ? `${attribute.name.namespace.name}:${attribute.name.name.name}`
        : attribute.name.name
    if (!SHARP_ATTRIBUTES.has(name)) continue
    const value = attribute.value
    try {
      if (value === null) props[name] = true
      else if (value.type === `Literal`) props[name] = value.value
      else if (value.type === `JSXExpressionContainer`) {
        if (value.expression.type === `JSXEmptyExpression`) continue
        props[name] = evaluate(value.expression, scopes)
      } else unresolved.push(name)
    } catch (e) {
      if (!(e instanceof Unknown)) throw e
      unresolved.push(name)
    }
  }
  return {
    insertAt: element.name.end,
    props: normalizeProps(props),
    unresolved,
    start: element.start,
    end: element.end,
  }
}
