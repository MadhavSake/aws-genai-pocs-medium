// Nobody deletes an employee through an agent. forbid always beats permit.
forbid(
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"hrtools___delete_employee",
  resource == AgentCore::Gateway::"__GATEWAY__"
);
