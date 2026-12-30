// An employee may submit their own expense, up to 10,000 rupees.
permit(
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"hrtools___submit_expense",
  resource == AgentCore::Gateway::"__GATEWAY__"
) when {
  principal.hasTag("username") &&
  principal.getTag("username") == context.input.employee_id &&
  context.input.amount <= 10000
};
