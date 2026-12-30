// A manager may approve expenses up to 50,000 rupees.
permit(
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"hrtools___approve_expense",
  resource == AgentCore::Gateway::"__GATEWAY__"
) when {
  principal.hasTag("cognito:groups") &&
  principal.getTag("cognito:groups") like "*managers*" &&
  context.input.amount <= 50000
};
