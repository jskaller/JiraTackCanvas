/**
 * How many uploaded files one ticket may carry (D101). Shared because the two
 * sides must agree: the server refuses an eleventh id and the form has to stop
 * the reviewer from selecting one, or the only feedback is a rejected create
 * after every upload has already happened.
 *
 * A screen recording counts as one of these; the screenshot does not (it has
 * its own upload id and is capped separately at one).
 */
export const MAX_ATTACHMENTS_PER_TICKET = 10;
