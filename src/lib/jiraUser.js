/** The user fields every JiraTack surface renders for assignee/reporter/people. */
export function mapJiraUser(user) {
  if (!user || !user.accountId) return null;
  return {
    accountId: user.accountId,
    displayName: user.displayName || null,
    avatarUrl: (user.avatarUrls && user.avatarUrls['48x48']) || null,
  };
}
