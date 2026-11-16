require("./src/global.css")

exports.onClientEntry = () => {
  window.__clientEntry = true
}

exports.onInitialClientRender = () => {
  window.__initialClientRender = true
}
