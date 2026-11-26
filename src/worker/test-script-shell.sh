#!/bin/sh
# Keep npm's lifecycle and environment. Only split the simple Node test script
# recognized by setup. Hooks and nested npm scripts keep their original command.
if [ "$1" != "-c" ] || [ "$2" != "$FOREMAN_TEST_SCRIPT" ] || { [ -n "$npm_config_script_shell" ] && [ "${npm_lifecycle_event-test}" != test ]; }; then
  exec /bin/sh "$@"
fi
patterns=$FOREMAN_TEST_PATTERNS
allowance=$FOREMAN_TEST_CONCURRENCY
alone=$FOREMAN_TEST_ALONE
only=$FOREMAN_TEST_FILE
unset FOREMAN_TEST_SCRIPT FOREMAN_TEST_PATTERNS FOREMAN_TEST_CONCURRENCY FOREMAN_TEST_ALONE FOREMAN_TEST_FILE npm_config_script_shell
if [ -n "$only" ]; then exec node --test --test-reporter=tap --test-concurrency=1 -- "$only"; fi
if [ -z "$patterns" ]; then
  if [ "$allowance" -eq 1 ]; then printf '%s\n' '# Foreman serial test group'; fi
  exec node --test --test-reporter=tap --test-concurrency="$allowance"
fi

run_group() {
  group=$1
  shift
  for path do
    shift
    case "$alone" in
      *"
${path#./}
"*) kind=alone ;;
      *) kind=parallel ;;
    esac
    if [ "$kind" = "$group" ]; then set -- "$@" "$path"; fi
  done
  if [ "$#" -eq 0 ]; then return 0; fi
  printf 'Foreman test file: %s\n' "$@"
  if [ "$group" = alone ]; then concurrency=1; else concurrency=$allowance; fi
  if [ "$concurrency" -eq 1 ]; then printf '%s\n' '# Foreman serial test group'; fi
  node --test --test-reporter=tap --test-concurrency="$concurrency" -- "$@"
}
# Word splitting and glob expansion match the original plain script operands.
set -- $patterns
run_group parallel "$@"
first=$?
run_group alone "$@"
last=$?
[ "$first" -eq 0 ] && [ "$last" -eq 0 ]
