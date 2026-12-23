// Load the class from Pi's extension loader so it matches the running CLI.
import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent"
import piConnection from "./index.js"

export default function extension(pi: ExtensionAPI) {
  piConnection(pi, AgentSession)
}
