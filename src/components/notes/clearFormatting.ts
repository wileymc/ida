import { $createParagraphNode, $getSelection, $isRangeSelection } from "lexical";
import { $forEachSelectedTextNode, $setBlocksType } from "@lexical/selection";
import { $isAutoLinkNode, $toggleLink } from "@lexical/link";

export function $clearFormatting() {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || selection.isCollapsed()) return;

  $toggleLink(null);
  $forEachSelectedTextNode((node) => {
    node.setFormat(0);
    node.setStyle("");
    const parent = node.getParent();
    if ($isAutoLinkNode(parent)) parent.setIsUnlinked(true);
  });

  // Block formatting applies to the containing paragraphs. Do not copy the
  // previous block's alignment or indent into the new plain paragraph.
  $setBlocksType(selection, $createParagraphNode, () => {});
  const nextSelection = $getSelection();
  if ($isRangeSelection(nextSelection)) {
    nextSelection.format = 0;
    nextSelection.style = "";
  }
}
