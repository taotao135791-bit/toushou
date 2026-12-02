import { createContext } from 'react'

/** Carries the durable reply identity to attachment controls nested in Markdown. */
export const AttachmentReply = createContext<string | undefined>(undefined)
