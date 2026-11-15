require("./src/global.css")

exports.onClientEntry = () => {
  window.__clientEntry = true
}
