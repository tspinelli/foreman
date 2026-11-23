Pod::Spec.new do |s|
  s.name = 'posthog-react-native'
  s.ios.deployment_target = '15.1'
  s.dependency 'PostHog', '~> 3.98.1'
end
