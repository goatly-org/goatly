import { installDevErrorReporter } from "./dev-errors"

/**
 * Develop: reports the page's errors from the start, in a script of its own before the client's.
 * An import of a name that a module does not export fails the linking of all of the client's
 * modules, before any of them runs.
 */
installDevErrorReporter((import.meta as any).hot, document.getElementById("___gatsby")!)
