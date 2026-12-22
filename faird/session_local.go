//go:build !linux

package main

// Only Linux builds include the detachable workspace daemon.
func remoteCommand(args []string) (bool, error) {
	return false, nil
}
