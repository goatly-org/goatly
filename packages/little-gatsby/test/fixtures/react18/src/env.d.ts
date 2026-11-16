// The bundler handles CSS imports (`import "./global.css"` in gatsby-browser). TypeScript checks
// side-effect imports since `noUncheckedSideEffectImports` became the default, so declare them.
declare module "*.css"
