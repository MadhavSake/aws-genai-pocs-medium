// HR may read any balance and delete records. The forbid policy below still wins on delete.
permit(
  principal is AgentCore::OAuthUser,
  action in [
    AgentCore::Action::"hrtools___get_leave_balance",
    AgentCore::Action::"hrtools___delete_employee"
  ],
  resource == AgentCore::Gateway::"__GATEWAY__"
) when {
  principal.hasTag("cognito:groups") &&
  principal.getTag("cognito:groups") like "*hr*"
};
