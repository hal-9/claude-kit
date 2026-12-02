window.SCENES = [
  {
    "id": "hook",
    "start": 0,
    "duration": 9.28,
    "captions": [
      {
        "text": "Agents can write a whole feature while you get coffee.",
        "start": 0,
        "end": 3.19
      },
      {
        "text": "The hard part is knowing whether to trust it.",
        "start": 3.19,
        "end": 5.84
      },
      {
        "text": "And still understanding your own code afterwards.",
        "start": 5.84,
        "end": 8.73
      }
    ]
  },
  {
    "id": "command",
    "start": 9.28,
    "duration": 10.49,
    "captions": [
      {
        "text": "Story loop takes one Shortcut story, or a GitHub issue, and one command, and carries it all the way to a reviewed pull request, ready for a human to merge.",
        "start": 9.28,
        "end": 19.22
      }
    ]
  },
  {
    "id": "contract",
    "start": 19.77,
    "duration": 21.45,
    "captions": [
      {
        "text": "It starts with a contract.",
        "start": 19.77,
        "end": 21.28
      },
      {
        "text": "The agent drafts the plan and the test steps, asks about the gaps, and proposes a lane, how careful this change has to be.",
        "start": 21.28,
        "end": 28.36
      },
      {
        "text": "It checks the plan against the mistakes earlier runs made.",
        "start": 28.36,
        "end": 31.73
      },
      {
        "text": "Nothing is built until you approve it, on one page of the board, with the goals, the planned map, and every hard decision next to what it was chosen over.",
        "start": 31.73,
        "end": 40.67
      }
    ]
  },
  {
    "id": "build",
    "start": 41.22,
    "duration": 8.49,
    "captions": [
      {
        "text": "Then it builds.",
        "start": 41.22,
        "end": 42.2
      },
      {
        "text": "The plan is split into tasks, and worker agents of different strengths write the code, one test at a time.",
        "start": 42.2,
        "end": 49.16
      }
    ]
  },
  {
    "id": "prove",
    "start": 49.71,
    "duration": 19.31,
    "captions": [
      {
        "text": "Now the work has to prove itself.",
        "start": 49.71,
        "end": 51.86
      },
      {
        "text": "A quality gate runs the linters, and looks for shortcuts.",
        "start": 51.86,
        "end": 55.57
      },
      {
        "text": "Then three checks run side by side.",
        "start": 55.57,
        "end": 57.85
      },
      {
        "text": "Every changed line is broken on purpose, to see if a test notices.",
        "start": 57.85,
        "end": 62.15
      },
      {
        "text": "An agent that never saw the code checks each test step in a real browser, and keeps a screenshot.",
        "start": 62.15,
        "end": 68.47
      }
    ]
  },
  {
    "id": "reviews",
    "start": 69.02,
    "duration": 20.38,
    "captions": [
      {
        "text": "And a second model, ideally from another company, tries to tear it apart, against your repo's own standards.",
        "start": 69.02,
        "end": 76.3
      },
      {
        "text": "Only the checked commit is pushed.",
        "start": 76.3,
        "end": 78.6
      },
      {
        "text": "Then GitHub Copilot reviews it, and the required CI has to pass.",
        "start": 78.6,
        "end": 82.91
      },
      {
        "text": "Clear defects are fixed, and go back through the loop.",
        "start": 82.91,
        "end": 86.56
      },
      {
        "text": "Open questions are parked for you.",
        "start": 86.56,
        "end": 88.85
      }
    ]
  },
  {
    "id": "learn",
    "start": 89.4,
    "duration": 16.99,
    "captions": [
      {
        "text": "Then it posts a report on the pull request, with what needs you first.",
        "start": 89.4,
        "end": 93.6
      },
      {
        "text": "A retro turns every correction into a lesson, and names the check that would catch it next time.",
        "start": 93.6,
        "end": 99.36
      },
      {
        "text": "A lesson that keeps coming back becomes a GitHub issue.",
        "start": 99.36,
        "end": 102.66
      },
      {
        "text": "And the next contract is checked against all of them.",
        "start": 102.66,
        "end": 105.84
      }
    ]
  },
  {
    "id": "human",
    "start": 106.39,
    "duration": 12.53,
    "captions": [
      {
        "text": "Then the run ends, and the checkout is free for the next story.",
        "start": 106.39,
        "end": 110.22
      },
      {
        "text": "When reviewers comment, run story loop review, in any session.",
        "start": 110.22,
        "end": 113.99
      },
      {
        "text": "Their comments are settled like any other finding, until a human merges.",
        "start": 113.99,
        "end": 118.37
      }
    ]
  },
  {
    "id": "board",
    "start": 118.92,
    "duration": 9.61,
    "captions": [
      {
        "text": "You follow all of it on a live board.",
        "start": 118.92,
        "end": 121.21
      },
      {
        "text": "The stages, and who is working on what.",
        "start": 121.21,
        "end": 123.63
      },
      {
        "text": "The review findings, and what was tested.",
        "start": 123.63,
        "end": 126.18
      },
      {
        "text": "And what the run has learned.",
        "start": 126.18,
        "end": 127.98
      }
    ]
  },
  {
    "id": "understand",
    "start": 128.53,
    "duration": 21.91,
    "captions": [
      {
        "text": "And you stay in touch with the code.",
        "start": 128.53,
        "end": 130.68
      },
      {
        "text": "The walkthrough opens with a map of how the change was built, its parts, the patterns they follow, and anything that drifted from the plan you signed.",
        "start": 130.68,
        "end": 139.66
      },
      {
        "text": "Then one chapter per test step, and every note says whether a test proves it, or it is only the agent's reading.",
        "start": 139.66,
        "end": 146.36
      },
      {
        "text": "If you disagree, tell the agent, and it picks up your note.",
        "start": 146.36,
        "end": 149.89
      }
    ]
  },
  {
    "id": "limits",
    "start": 150.44,
    "duration": 8.44,
    "captions": [
      {
        "text": "Some things it will never do.",
        "start": 150.44,
        "end": 152.4
      },
      {
        "text": "It pushes only to the story branch.",
        "start": 152.4,
        "end": 154.76
      },
      {
        "text": "It never merges.",
        "start": 154.76,
        "end": 155.84
      },
      {
        "text": "A human approves, and a human merges.",
        "start": 155.84,
        "end": 158.33
      }
    ]
  },
  {
    "id": "start",
    "start": 158.88,
    "duration": 9,
    "captions": [
      {
        "text": "To begin, run story loop setup.",
        "start": 158.88,
        "end": 160.79
      },
      {
        "text": "It checks your machine, and walks you through anything that is missing.",
        "start": 160.79,
        "end": 165.17
      },
      {
        "text": "Then pick a small story, and watch.",
        "start": 165.17,
        "end": 167.33
      }
    ]
  }
]
