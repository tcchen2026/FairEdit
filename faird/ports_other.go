//go:build !linux

package main

import "errors"

// Only an SSH host lists its ports, and every SSH host runs Linux.
func listeningPorts() (any, error) {
	return nil, errors.New("Listing ports requires a Linux host.")
}
