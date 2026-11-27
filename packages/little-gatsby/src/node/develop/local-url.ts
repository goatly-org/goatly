/**
 * The site's URL as develop prints it: a wildcard host (all interfaces) as localhost, an IPv6
 * address in brackets.
 */
export function localUrl(host: string, port: number): string {
  const name =
    host === "" || host === "0.0.0.0" || host === "::" || host === "[::]" ? "localhost" : host
  return `http://${name.includes(":") && !name.startsWith("[") ? `[${name}]` : name}:${port}/`
}
