/** @jsxImportSource theme-ui */
import { Box, Button, Heading, useColorMode } from "theme-ui"

export default function IndexPage() {
  const [colorMode, setColorMode] = useColorMode()
  return (
    <Box as="main" p={3}>
      <Heading id="title" sx={{ color: "primary" }}>
        Hello Theme UI
      </Heading>
      <p id="intro" sx={{ mt: 4, fontWeight: 700 }}>
        Styled with the sx prop
      </p>
      <Button id="mode" onClick={() => setColorMode(colorMode === "light" ? "dark" : "light")}>
        Mode: {colorMode}
      </Button>
      <a href="/about/">About</a>
    </Box>
  )
}
