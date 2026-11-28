package cli

import (
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/term"
)

// PromptHidden reads a secret without echoing it on a TTY.
func PromptHidden(label string, preserveWhitespace bool) (string, error) {
	if !term.IsTerminal(int(os.Stdin.Fd())) {
		data, err := io.ReadAll(os.Stdin)
		if err != nil {
			return "", err
		}
		value := string(data)
		if !preserveWhitespace {
			return strings.TrimSpace(value), nil
		}
		return strings.TrimSuffix(strings.TrimSuffix(value, "\n"), "\r"), nil
	}

	fmt.Print(label)
	data, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Println()
	if err != nil {
		return "", err
	}
	value := string(data)
	if !preserveWhitespace {
		return strings.TrimSpace(value), nil
	}
	return value, nil
}

// ReadStdin reads all standard input.
func ReadStdin() (string, error) {
	data, err := io.ReadAll(os.Stdin)
	return string(data), err
}
