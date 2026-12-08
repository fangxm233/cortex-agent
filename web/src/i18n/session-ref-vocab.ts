// Conversations referenced from a message: the composer's `#` picker and chips, the chips in the
// transcript, and the session menus' reference actions.
export const sessionRefEn = {
  srMenu: 'Conversations',
  srNone: 'No conversations found',
  srFull: 'Up to {n} conversations per message',
  srKeyPick: 'reference',
  srRemove: 'Remove referenced conversation',
  srOpen: 'Open conversation',
  srDeleted: 'Deleted conversation',
  srReferenceHere: 'Reference in current conversation',
  srCopyLink: 'Copy reference link',
};
export const sessionRefZh: Record<keyof typeof sessionRefEn, string> = {
  srMenu: '对话',
  srNone: '没有找到对话',
  srFull: '每条消息最多引用 {n} 个对话',
  srKeyPick: '引用',
  srRemove: '移除引用的对话',
  srOpen: '打开对话',
  srDeleted: '已删除的对话',
  srReferenceHere: '引用到当前对话',
  srCopyLink: '复制引用链接',
};
