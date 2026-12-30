// An employee may read only their own leave balance.
permit(
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"hrtools___get_leave_balance",
  resource == AgentCore::Gateway::"__GATEWAY__"
) when {
  principal.hasTag("username") &&
  principal.getTag("username") == context.input.employee_id
};
