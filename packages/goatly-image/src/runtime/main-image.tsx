import type { FunctionComponent } from "react"
import { Picture } from "./picture"
import type { PictureProps } from "./types"

/** the image, and in <noscript> the same image loaded at once */
export const MainImage: FunctionComponent<PictureProps> = function MainImage(props) {
  return (
    <>
      <Picture {...props} />
      <noscript>
        <Picture {...props} shouldLoad={true} />
      </noscript>
    </>
  )
}

MainImage.displayName = `MainImage`
