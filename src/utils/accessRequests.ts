export type AccessRequestLead = {
  id: string;
  email: string;
  how_can_we_help?: string | null;
  created_at: number;
};

export const formatAccessRequestForClipboard = (
  request: AccessRequestLead,
): string => {
  const message = request.how_can_we_help?.trim() || "Not provided";
  const submittedAt = new Date(request.created_at * 1000).toISOString();

  return [
    `Email: ${request.email}`,
    `How can we help? ${message}`,
    `Submitted: ${submittedAt}`,
  ].join("\n");
};

export const formatAccessRequestsForClipboard = (
  requests: AccessRequestLead[],
): string => requests.map(formatAccessRequestForClipboard).join("\n\n---\n\n");
